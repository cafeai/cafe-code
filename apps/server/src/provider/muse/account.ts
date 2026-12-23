import type { ServerProviderAccountRateLimits, ServerProviderModel } from "@cafecode/contracts";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { MuseHost } from "./transport.ts";

// Muse Code 1.5.1, experimental MSP AccountState, UsageRefreshResult and
// ModelListResult. Decode only the fields Cafe consumes. Neither raw decoder
// errors nor RPC failure payloads belong in the provider snapshot or chat.
const Text = Schema.NonEmptyString.check(
  Schema.isMaxLength(256),
  Schema.isTrimmed(),
  Schema.makeFilter((value) => !/\p{Cc}/u.test(value)),
);
const Account = Schema.Struct({
  credentialRequired: Schema.Boolean,
  state: Text,
  label: Schema.optionalKey(Text),
});
const Milliseconds = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 253_402_300_799_999 }),
);
const Window = {
  resetsAtMs: Milliseconds,
  // Muse can report overage above 100. Keep the native percentage.
  usedPercent: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
};
const Observation = Schema.Struct({
  observedAtMs: Milliseconds,
  window: Schema.Struct({
    ...Window,
    windowDurationMins: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  weekly: Schema.Struct(Window),
});
// usage/changed has a required machine tier. It is never a display name.
export const isMuseUsageObservation = Schema.is(
  Schema.Struct({ ...Observation.fields, tier: Text }),
);
const Usage = Schema.Struct({
  subscriptionActive: Schema.Boolean,
  tierName: Schema.optionalKey(Text),
  usage: Schema.optionalKey(Observation),
});
const Effort = Schema.Literals([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);
const CatalogRow = Schema.Struct({
  providerId: Schema.Literal("meta"),
  profileId: Schema.NullOr(Text),
  modelId: Text,
  displayLabel: Text,
  isDefault: Schema.Boolean,
  variants: Schema.optionalKey(
    Schema.Union([
      Schema.Literal("unknown"),
      Schema.Array(Effort).check(Schema.isMaxLength(8), Schema.isUnique()),
    ]),
  ),
  defaultReasoningEffort: Schema.optionalKey(Effort),
});
const Catalog = Schema.Struct({
  providerId: Schema.Literal("meta"),
  profileId: Schema.NullOr(Text),
  source: Schema.Literals(["providerCatalog", "bundledCatalog"]),
  models: Schema.Array(CatalogRow).check(Schema.isMaxLength(512)),
});

const messages = {
  account: "Muse Code could not verify the selected login. Check your CLI sign-in and refresh.",
  signedOut: "Sign in to Muse Code with a subscription to start chatting.",
  key: "Muse Code selected an API key. Remove the key in Muse and sign in through the browser to use a subscription.",
  changed: "The Muse Code login changed. Refresh this provider and reopen the session.",
  subscription: "Muse Code could not verify an active subscription. Check the plan and refresh.",
  inactive: "This Muse Code login has no active subscription. Select a subscribed browser login.",
  catalog: "Muse Code could not verify the Meta model list. Refresh this provider.",
  empty: "Muse Code returned no available models. Check your subscription and refresh.",
  model: "The selected model is unavailable in Muse Code. Refresh and choose an available model.",
  effort:
    "The selected reasoning effort is unavailable for this Muse model. Choose another effort.",
};

export class MuseAccountError extends Data.TaggedError("MuseAccountError")<{
  readonly reason: keyof typeof messages;
}> {
  override get message() {
    return messages[this.reason];
  }
}
const fail = (reason: keyof typeof messages) => Effect.fail(new MuseAccountError({ reason }));

export interface MuseSubscription {
  /** Optional display metadata, useful for detecting a change but never proof of identity. */
  readonly label: string | undefined;
  readonly tierName: string | undefined;
  readonly accountRateLimits: ServerProviderAccountRateLimits | undefined;
}

function subscription(
  label: string | undefined,
  result: typeof Usage.Type,
  now: number,
): MuseSubscription {
  const { tierName, usage } = result;
  // UsageRefreshResult explicitly permits active plans with no observation.
  // Never turn the machine-readable usage.tier into a plan name or invent
  // percentages/reset times. MSP uses ms, Cafe's wire windows use seconds.
  return {
    label,
    tierName,
    accountRateLimits:
      tierName === undefined && !usage
        ? undefined
        : {
            checkedAt: DateTime.formatIso(DateTime.makeUnsafe(usage?.observedAtMs ?? now)),
            rateLimits: {
              limitId: "muse",
              limitName: "Muse Code",
              ...(tierName ? { planType: tierName } : {}),
              ...(usage
                ? {
                    primary: {
                      usedPercent: usage.window.usedPercent,
                      resetsAt: Math.floor(usage.window.resetsAtMs / 1000),
                      windowDurationMins: usage.window.windowDurationMins,
                    },
                    secondary: {
                      usedPercent: usage.weekly.usedPercent,
                      resetsAt: Math.floor(usage.weekly.resetsAtMs / 1000),
                      windowDurationMins: 7 * 24 * 60,
                    },
                  }
                : {}),
            },
          },
  };
}

export interface MuseCatalog {
  readonly source: (typeof Catalog.Type)["source"];
  readonly models: ReadonlyArray<ServerProviderModel>;
}

function toModel(row: typeof CatalogRow.Type, index: number): ServerProviderModel {
  const efforts = row.variants === "unknown" ? undefined : row.variants;
  return {
    slug: row.modelId,
    name: row.displayLabel,
    isCustom: false,
    isDefault: index === 0,
    capabilities: {
      inputModalities: ["text", "image"],
      supportsAutoMode: false,
      optionDescriptors: efforts?.length
        ? [
            {
              type: "select",
              id: "reasoningEffort",
              label: "Reasoning effort",
              options: efforts.map((id) => ({
                id,
                label: id === "xhigh" ? "Extra high" : id.charAt(0).toUpperCase() + id.slice(1),
                isDefault: id === row.defaultReasoningEffort,
              })),
            },
          ]
        : [],
    },
  };
}

const priority = (row: typeof CatalogRow.Type) =>
  row.modelId === "muse-ember-1.1" ? 0 : row.isDefault ? 1 : 2;

export function selectMuseModel(
  catalog: MuseCatalog,
  modelId: string | undefined,
  reasoningEffort: string | undefined,
): Effect.Effect<ServerProviderModel, MuseAccountError> {
  const selected =
    modelId === undefined
      ? catalog.models[0]
      : catalog.models.find((model) => model.slug === modelId);
  if (!selected) return fail("model");
  if (
    reasoningEffort !== undefined &&
    !selected.capabilities?.optionDescriptors?.some(
      (option) =>
        option.type === "select" &&
        option.id === "reasoningEffort" &&
        option.options.some((choice) => choice.id === reasoningEffort),
    )
  )
    return fail("effort");
  return Effect.succeed(selected);
}

// usage/refresh mints a new credential and is limited to one attempt per
// host per minute. Serialize the refresh and independent pre-submit account
// checks. Never share a mint between the discovery process and a chat.
const REFRESH_INTERVAL_NS = 60_000_000_000n;

export function makeMuseAccount(host: Pick<MuseHost, "request">) {
  const permit = Semaphore.makeUnsafe(1);
  let retired = false;
  let verified: MuseSubscription | undefined;
  let attemptedAt: bigint | undefined;
  const invalidate = () => {
    retired = true;
    verified = undefined;
  };

  const login = Effect.gen(function* () {
    if (retired) return yield* fail("changed");
    const account = yield* host.request("account/read", {}).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Account)),
      Effect.mapError(() => new MuseAccountError({ reason: "account" })),
    );
    // https://dev.meta.ai/docs/muse-code/auth — stored keys, too, take
    // priority over browser sign-in. Never attempt a key-based fallback.
    if (retired) return yield* fail("changed");
    if (account.state === "envKey" || account.state === "apiKey") return yield* fail("key");
    if (account.state === "loggedOut") return yield* fail("signedOut");
    if (!account.credentialRequired || account.state !== "accountLogin")
      return yield* fail("account");
    if (verified && verified.label !== account.label) return yield* fail("changed");
    return account.label;
  });

  // Settings can distinguish a verified browser login with no subscription
  // from a signed-out profile. Only verify can admit a session or a command.
  const inspect = Effect.gen(function* () {
    const label = yield* login;
    const now = yield* Clock.monotonicTimeNanos;
    if (retired) return yield* fail("changed");
    if (attemptedAt !== undefined && now - attemptedAt < REFRESH_INTERVAL_NS) {
      if (!verified) return yield* fail("subscription");
      return { active: true as const, subscription: verified };
    }
    attemptedAt = now;
    const result = yield* host.request("usage/refresh", {}).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Usage)),
      Effect.mapError(() => new MuseAccountError({ reason: "subscription" })),
    );
    const received = yield* Clock.currentTimeMillis;
    const after = yield* login;
    if (retired || after !== label) return yield* fail("changed");
    if (!result.subscriptionActive) {
      invalidate();
      return { active: false as const, label, message: messages.inactive };
    }
    verified = subscription(label, result, received);
    return { active: true as const, subscription: verified };
  }).pipe(
    // Invalidate before releasing the permit. A queued caller must never
    // borrow an old successful read after a failed check or sign-out.
    Effect.onError(() => Effect.sync(invalidate)),
    permit.withPermits(1),
  );
  const verify = inspect.pipe(
    Effect.flatMap((account) =>
      account.active ? Effect.succeed(account.subscription) : fail("inactive"),
    ),
  );

  const catalog: Effect.Effect<MuseCatalog, MuseAccountError> = Effect.gen(function* () {
    if (retired) return yield* fail("changed");
    const { models, source, profileId } = yield* host.request("model/list", {}).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Catalog)),
      Effect.mapError(() => new MuseAccountError({ reason: "catalog" })),
    );
    if (retired) return yield* fail("changed");
    if (models.length === 0) return yield* fail("empty");
    const seen = new Set<string>();
    for (const row of models) {
      if (
        seen.has(row.modelId) ||
        row.profileId !== profileId ||
        (row.defaultReasoningEffort !== undefined &&
          (row.variants === "unknown" || !row.variants?.includes(row.defaultReasoningEffort)))
      ) {
        return yield* fail("catalog");
      }
      seen.add(row.modelId);
    }
    return { source, models: models.toSorted((a, b) => priority(a) - priority(b)).map(toModel) };
  });
  return { inspect, verify, catalog, invalidate };
}
