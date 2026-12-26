import {
  type BehaviorCatalog,
  type BehaviorPolicy,
  type BehaviorPredicate,
  CommandId,
  EventId,
  MessageId,
  type OrchestrationEvent,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderAccountRateLimits,
  type ServerProviderAccountRateLimitWindow,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import { describe, expect, it } from "vitest";

import { testPolicyCatalog } from "../orchestration/promptAdmission.testSupport.ts";
import {
  mergeProviderAccountRateLimitSnapshot,
  mergeProviderSnapshot,
} from "../provider/Layers/ProviderRegistry.ts";
import { preparePromptAdmission, promptAdmissionDenial, promptOperations } from "./admission.ts";
import { readBehaviorPackage } from "./package.ts";

const now = "2026-10-04T12:00:00.000Z";
const nowMs = Date.parse(now);
const threadId = ThreadId.make("fixture");
const instanceId = ProviderInstanceId.make("team");
const modelSelection = { instanceId, model: "test-model" };
const base = {
  eventId: EventId.make("fixture"),
  aggregateKind: "thread",
  aggregateId: threadId,
  occurredAt: now,
  commandId: CommandId.make("fixture"),
  correlationId: null,
  causationEventId: null,
  metadata: {},
} as const;
const message = { threadId, messageId: MessageId.make("test-message"), createdAt: now };
const start = {
  ...base,
  type: "thread.turn-start-requested",
  payload: { ...message, modelSelection, runtimeMode: "full-access", interactionMode: "default" },
} satisfies Omit<Extract<OrchestrationEvent, { type: "thread.turn-start-requested" }>, "sequence">;
const steer = {
  ...base,
  type: "thread.turn-steer-requested",
  payload: { ...message, expectedTurnId: TurnId.make("active") },
} satisfies Omit<Extract<OrchestrationEvent, { type: "thread.turn-steer-requested" }>, "sequence">;
const quota = {
  fact: "quota",
  limitId: "team-window",
  window: "primary",
  op: "gte",
  value: 50,
  maxAgeSeconds: 60,
} as const satisfies BehaviorPredicate;
const account: ServerProviderAccountRateLimits = {
  checkedAt: now,
  rateLimits: {
    limitId: quota.limitId,
    primary: { usedPercent: 50, resetsAt: nowMs / 1000 + 10, observedAt: now },
  },
};
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  accountGeneration: "ed68ea61-7d7a-4d09-b3b6-64218dd9b854",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: now,
  models: [],
  slashCommands: [],
  skills: [],
  accountRateLimits: account,
};

function withPrimaryWindow(primary: ServerProviderAccountRateLimitWindow): ServerProvider {
  return {
    ...provider,
    accountRateLimits: { ...account, rateLimits: { limitId: quota.limitId, primary } },
  };
}

function evaluate(catalog: BehaviorCatalog, providers: readonly ServerProvider[] = [provider]) {
  const prepared = Effect.runSync(
    preparePromptAdmission(catalog, ["start"], Effect.succeed(providers)),
  );
  return prepared && promptAdmissionDenial(prepared, [start], undefined, nowMs);
}

describe("declarative prompt admission", () => {
  it("loads the shipped guard ZIP and only blocks fresh readings at its threshold", async () => {
    const archive = await Effect.runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.readFile(
          fileURLToPath(
            new URL("../../../../docs/examples/quota-guard.cafe-plugin.zip", import.meta.url),
          ),
        ),
      ).pipe(Effect.provide(NodeServices.layer)),
    );
    const { revision } = await readBehaviorPackage(archive);
    const catalog = { generation: 1, entries: [{ ...revision, enabled: true }] };
    const reading = (usedPercent: number, age: number) =>
      evaluate(catalog, [
        {
          ...provider,
          accountRateLimits: {
            checkedAt: now,
            rateLimits: {
              limitId: "codex",
              primary: {
                usedPercent,
                observedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - age * 1000)),
              },
            },
          },
        },
      ]);
    expect(reading(89, 10)).toBeNull();
    expect(reading(90, 10)).toBe("policy-denied:quota-guard");
    expect(reading(95, 301)).toBeNull();
    expect(evaluate(catalog, [])).toBeNull();
  });

  it("matches exact instance, driver, model and bucket with inclusive thresholds", () => {
    const rule = testPolicyCatalog({
      when: [
        { fact: "instance", op: "is", value: instanceId },
        { fact: "provider", op: "is", value: "codex" },
        { fact: "model", op: "isNot", value: "other" },
        quota,
      ],
    });
    expect(evaluate(rule)).toBe("policy-denied:test-policy");
    const other = { ...provider, instanceId: ProviderInstanceId.make("other") };
    const updated = {
      ...provider,
      accountGeneration: "ef50d562-8533-4ae3-8171-33fe41609a11",
      accountRateLimits: {
        ...account,
        rateLimitsByLimitId: {
          "team-window": {
            primary: { usedPercent: 49, observedAt: now },
            secondary: { usedPercent: 0, observedAt: now },
          },
          other: {
            normalModelSlug: modelSelection.model,
            primary: { usedPercent: 100, observedAt: now },
          },
        },
      },
    };
    expect(evaluate(rule, [other, updated])).toBeNull();
    expect(evaluate(rule, [other])).toBeNull();
    const secondary = testPolicyCatalog({
      when: [{ ...quota, window: "secondary", op: "lte", value: 0 }],
    });
    expect(evaluate(secondary, [updated])).toBe("policy-denied:test-policy");
  });

  it("does not renew a stale window through sparse quota or metadata updates", () => {
    const deny = testPolicyCatalog({ when: [quota], onUnknown: "deny" });
    const old = "2026-10-04T11:58:00.000Z";
    const probe = mergeProviderSnapshot(undefined, {
      ...provider,
      accountRateLimits: {
        checkedAt: old,
        rateLimits: { limitId: "codex" },
        rateLimitsByLimitId: { [quota.limitId]: { primary: { usedPercent: 49 } } },
      },
    });
    expect(evaluate(deny, [probe])).toBe("policy-denied:test-policy");
    let previous = probe.accountRateLimits;
    for (const update of [
      { limitId: "other", snapshot: { primary: { usedPercent: 5 } } },
      { limitId: quota.limitId, snapshot: { secondary: { usedPercent: 10 } } },
      { limitId: quota.limitId, snapshot: { planType: "pro" } },
    ]) {
      previous = mergeProviderAccountRateLimitSnapshot({ previous, ...update, checkedAt: now });
      expect(previous.checkedAt).toBe(now);
      expect(previous.rateLimitsByLimitId?.[quota.limitId]?.primary?.observedAt).toBe(old);
      expect(evaluate(deny, [{ ...provider, accountRateLimits: previous }])).toBe(
        "policy-denied:test-policy",
      );
    }
    const fresh = mergeProviderAccountRateLimitSnapshot({
      previous,
      limitId: quota.limitId,
      snapshot: { primary: { usedPercent: 49 } },
      checkedAt: now,
    });
    expect(evaluate(deny, [{ ...provider, accountRateLimits: fresh }])).toBeNull();
  });

  it("honors the declared unknown outcome for stale, unqualified and missing facts", () => {
    const allow = testPolicyCatalog({ when: [quota] });
    const deny = testPolicyCatalog({ when: [quota], onUnknown: "deny" });
    const nowSeconds = nowMs / 1000;
    const cases: ServerProvider[] = [
      { ...provider, enabled: false },
      { ...provider, installed: false },
      { ...provider, availability: "unavailable" },
      { ...provider, auth: { status: "unauthenticated" } },
      { ...provider, accountRateLimits: { ...account, stale: true } },
      withPrimaryWindow({ usedPercent: 99 }),
      withPrimaryWindow({ usedPercent: 99, observedAt: "2026-10-04T11:58:59.000Z" }),
      withPrimaryWindow({ usedPercent: 99, observedAt: "2026-10-04T12:00:01.000Z" }),
      {
        ...provider,
        accountRateLimits: {
          ...account,
          rateLimits: {
            limitId: quota.limitId,
            primary: { usedPercent: 99, resetsAt: nowSeconds, observedAt: now },
          },
        },
      },
      {
        ...provider,
        accountRateLimits: {
          ...account,
          rateLimits: {
            limitId: quota.limitId,
            primary: { resetsAt: nowSeconds + 1, observedAt: now },
          },
        },
      },
      {
        ...provider,
        accountRateLimits: {
          ...account,
          rateLimits: {
            limitId: "other",
            primary: { usedPercent: 99, observedAt: now },
          },
        },
      },
    ];
    for (const candidate of cases) {
      expect(evaluate(allow, [candidate])).toBeNull();
      expect(evaluate(deny, [candidate])).toBe("policy-denied:test-policy");
    }
    expect(evaluate(deny, [])).toBe("policy-denied:test-policy");
    expect(
      evaluate(
        testPolicyCatalog({
          when: [quota, { fact: "model", op: "is", value: "different" }],
          onUnknown: "deny",
        }),
        [],
      ),
    ).toBeNull();
  });

  it("reads no provider snapshots for local facts, inactive rules, recovery, or a different operation", () => {
    const noRead = Effect.die(new Error("unexpected provider read"));
    const check = (catalog: BehaviorCatalog) =>
      Effect.runSync(preparePromptAdmission(catalog, ["start"], noRead));
    const policy: Partial<BehaviorPolicy> = { when: [quota] };
    expect(check(testPolicyCatalog(policy, false))).toBeNull();
    expect(check({ ...testPolicyCatalog(policy), recovery: true })).toBeNull();
    expect(check(testPolicyCatalog({ ...policy, operations: ["steer"] }))).toBeNull();
    expect(check(testPolicyCatalog())).not.toBeNull();
    const guarded = {
      ...start,
      payload: {
        ...start.payload,
        terminalSteerRecovery: { staleTurnId: steer.payload.expectedTurnId, intentSequence: 1 },
      },
    };
    const recovering = {
      ...start,
      payload: {
        ...start.payload,
        runtimeRecovery: {
          turnId: steer.payload.expectedTurnId,
          sourceEventSequence: 1,
          sessionUpdatedAt: now,
        },
      },
    };
    expect(promptOperations([guarded, recovering])).toEqual([]);
  });

  it("checks later intents and steers against the bound session even when selection has moved", () => {
    const catalog = testPolicyCatalog({
      operations: ["steer"],
      when: [{ fact: "instance", op: "is", value: "running-account" }],
    });
    const prepared = Effect.runSync(
      preparePromptAdmission(catalog, promptOperations([start, steer]), undefined),
    );
    if (!prepared) throw new Error("missing prepared policy");
    expect(
      promptAdmissionDenial(
        prepared,
        [start, steer],
        {
          id: threadId,
          modelSelection,
          session: {
            threadId,
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("running-account"),
            activeTurnId: steer.payload.expectedTurnId,
            runtimeMode: "full-access",
            status: "running",
            lastError: null,
            updatedAt: now,
          },
        },
        nowMs,
      ),
    ).toBe("policy-denied:test-policy");
  });

  it("never interpolates invalid ids, titles or policy text into receipts", () => {
    const catalog = testPolicyCatalog({ when: [quota] });
    const entry = catalog.entries[0]!;
    expect(
      evaluate({
        ...catalog,
        entries: [
          {
            ...entry,
            plugin: { ...entry.plugin, id: "oops\nprivate body" },
          },
        ],
      }),
    ).toBeNull();
    expect(
      evaluate({
        ...catalog,
        entries: [
          {
            ...entry,
            plugin: { ...entry.plugin, name: "private body" },
          },
        ],
      }),
    ).toBe("policy-denied:test-policy");
  });
});
