import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { makeMuseAccount, selectMuseModel } from "./account.ts";

const browser = { credentialRequired: true, state: "accountLogin", label: "private identity" };
const active = { subscriptionActive: true, tierName: "Pro" };
const meta = { providerId: "meta", profileId: "fixture" };
const ember = {
  ...meta,
  modelId: "muse-ember-1.1",
  displayLabel: "Ember 1.1",
  isDefault: false,
  variants: ["minimal", "low", "medium", "high", "xhigh", "max"],
  defaultReasoningEffort: "max",
};
const wonder = {
  ...meta,
  modelId: "muse-wonder-1.0",
  displayLabel: "Wonder 1.0",
  isDefault: true,
  variants: ["low", "high"],
  defaultReasoningEffort: "high",
};
const models = { ...meta, source: "providerCatalog", models: [wonder, ember] };

describe("Muse subscription admission", () => {
  it.effect("requires a browser credential before refreshing usage", () =>
    Effect.gen(function* () {
      for (const login of [
        { ...browser, state: "envKey" },
        { ...browser, state: "apiKey" },
        { ...browser, state: "loggedOut" },
        { ...browser, state: "unexpected" },
        { ...browser, credentialRequired: false },
        { state: "accountLogin" },
      ]) {
        const calls: string[] = [];
        const account = makeMuseAccount({
          request: (method) =>
            Effect.sync(() => {
              calls.push(method);
              return login;
            }),
        });
        const failure = yield* Effect.flip(account.verify);
        assert.notInclude(failure.message, browser.label);
        assert.deepEqual(calls, ["account/read"]);
      }
    }),
  );

  it.effect(
    "refuses malformed and inactive subscriptions even when usage or a plan is present",
    () =>
      Effect.gen(function* () {
        for (const usage of [
          {},
          { tierName: "Pro" },
          { ...active, subscriptionActive: false },
          { ...active, subscriptionActive: "true" },
          { ...active, usage: null },
        ]) {
          const account = makeMuseAccount({
            request: (method) => Effect.succeed(method === "account/read" ? browser : usage),
          });
          const failure = yield* Effect.flip(account.verify);
          assert.oneOf(failure.reason, ["inactive", "subscription"]);
        }
      }),
  );

  it.effect(
    "checks the login on every submission and shares just one mint per minute and host",
    () =>
      Effect.gen(function* () {
        const calls: string[] = [];
        let login = browser;
        const host = {
          request: (method: string) =>
            Effect.sync(() => {
              calls.push(method);
              return method === "account/read" ? login : active;
            }),
        };
        const account = makeMuseAccount(host);
        const [first, next] = yield* Effect.all([account.verify, account.verify], {
          concurrency: 2,
        });
        assert.deepEqual(first, next);
        assert.deepEqual(first.accountRateLimits?.rateLimits, {
          limitId: "muse",
          limitName: "Muse Code",
          planType: "Pro",
        });
        assert.deepEqual(calls, ["account/read", "usage/refresh", "account/read", "account/read"]);
        yield* TestClock.adjust(59_999);
        yield* account.verify;
        assert.equal(calls.filter((method) => method === "usage/refresh").length, 1);
        yield* TestClock.adjust(1);
        yield* account.verify;
        assert.equal(calls.filter((method) => method === "usage/refresh").length, 2);
        yield* makeMuseAccount(host).verify;
        assert.equal(calls.filter((method) => method === "usage/refresh").length, 3);
        login = { ...browser, state: "apiKey" };
        assert.equal((yield* Effect.flip(account.verify)).reason, "key");
        login = browser;
        yield* Effect.flip(account.verify);
      }),
  );

  it.effect("does not reuse an earlier subscription after a failed recheck", () =>
    Effect.gen(function* () {
      let activePlan = true;
      const account = makeMuseAccount({
        request: (method) =>
          Effect.succeed(method === "account/read" ? browser : { subscriptionActive: activePlan }),
      });
      const subscription = yield* account.verify;
      assert.isUndefined(subscription.tierName);
      assert.isUndefined(subscription.accountRateLimits);
      activePlan = false;
      yield* TestClock.adjust("1 minute");
      assert.equal((yield* Effect.flip(account.verify)).reason, "inactive");
      yield* Effect.flip(account.verify);
    }),
  );

  it.effect("withdraws approval if account/changed races the mint or the post-read disagrees", () =>
    Effect.gen(function* () {
      for (const change of ["notification", "label", "source"]) {
        let login = browser;
        const account = makeMuseAccount({
          request: (method) =>
            Effect.sync(() => {
              if (method === "account/read") return login;
              if (change === "notification") account.invalidate();
              if (change === "label") login = { ...browser, label: "other" };
              if (change === "source") login = { ...browser, state: "apiKey" };
              return active;
            }),
        });
        yield* Effect.flip(account.verify);
        yield* Effect.flip(account.verify);
      }
    }),
  );

  it.effect("keeps provider timestamps, durations and over-quota percentages", () =>
    Effect.gen(function* () {
      const result = {
        ...active,
        usage: {
          tier: "opaque tier id",
          observedAtMs: 1_800_000_000_023,
          window: { usedPercent: 112, resetsAtMs: 1_800_005_000_460, windowDurationMins: 300 },
          weekly: { usedPercent: 0, resetsAtMs: 1_800_120_000_000 },
        },
      };
      const account = makeMuseAccount({
        request: (method) => Effect.succeed(method === "account/read" ? browser : result),
      });
      assert.deepEqual((yield* account.verify).accountRateLimits, {
        checkedAt: "2027-01-15T08:00:00.023Z",
        rateLimits: {
          limitId: "muse",
          limitName: "Muse Code",
          planType: "Pro",
          primary: { usedPercent: 112, resetsAt: 1_800_005_000, windowDurationMins: 300 },
          secondary: { usedPercent: 0, resetsAt: 1_800_120_000, windowDurationMins: 10_080 },
        },
      });
    }),
  );
});

const readCatalog = (value: unknown) =>
  makeMuseAccount({ request: () => Effect.succeed(value) }).catalog;

describe("Muse model discovery", () => {
  it.effect(
    "prefers Ember when available and verifies explicit model and effort against their own row",
    () =>
      Effect.gen(function* () {
        const catalog = yield* readCatalog(models);
        assert.deepEqual(
          catalog.models.map((row) => [row.slug, row.isDefault]),
          [
            [ember.modelId, true],
            [wonder.modelId, false],
          ],
        );
        assert.equal((yield* selectMuseModel(catalog, undefined, undefined)).slug, ember.modelId);
        const choice = yield* selectMuseModel(catalog, wonder.modelId, "high");
        assert.deepEqual(choice.capabilities?.optionDescriptors, [
          {
            id: "reasoningEffort",
            label: "Reasoning effort",
            type: "select",
            options: [
              { id: "low", label: "Low", isDefault: false },
              { id: "high", label: "High", isDefault: true },
            ],
          },
        ]);
        assert.equal(
          (yield* Effect.flip(selectMuseModel(catalog, wonder.modelId, "max"))).reason,
          "effort",
        );
        const reduced = yield* readCatalog({ ...models, models: [wonder] });
        assert.equal((yield* selectMuseModel(reduced, undefined, undefined)).slug, wonder.modelId);
        assert.equal(
          (yield* Effect.flip(selectMuseModel(reduced, ember.modelId, undefined))).reason,
          "model",
        );
      }),
  );

  it.effect(
    "preserves bundled provenance and declines unknown capabilities, fake or conflicting rows",
    () =>
      Effect.gen(function* () {
        const unknown = {
          ...meta,
          modelId: "other",
          displayLabel: "Other",
          isDefault: false,
          variants: "unknown",
        };
        const bundled = yield* readCatalog({
          ...models,
          source: "bundledCatalog",
          models: [unknown],
        });
        assert.equal(bundled.source, "bundledCatalog");
        assert.deepEqual(bundled.models[0]?.capabilities?.optionDescriptors, []);
        yield* Effect.flip(selectMuseModel(bundled, "other", "low"));
        for (const value of [
          { ...models, source: "fakeCatalog" },
          { ...models, providerId: "local" },
          { ...models, models: [] },
          { ...models, models: [ember, ember] },
          { ...models, models: [{ ...ember, profileId: "other" }] },
          { ...models, models: [{ ...ember, providerId: "echo" }] },
          { ...models, models: [{ ...ember, variants: ["low"] }] },
          { ...models, models: [{ ...ember, variants: ["max", "max"] }] },
        ])
          yield* Effect.flip(readCatalog(value));
      }),
  );
});
