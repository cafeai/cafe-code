import type { ProviderSecurityInput, ProviderSecurityResult } from "@cafecode/contracts";
import * as Effect from "effect/Effect";

export interface ProviderSecurityAuthority {
  readonly key: string;
  readonly configuration: string;
}

/** Exact-owner reads avoid copying every session's potentially large public
 * evidence through the daemon on a small composer-status update. */
export const readOwnedProviderSecurity = (
  input: ProviderSecurityInput,
  authority: Effect.Effect<ProviderSecurityAuthority | undefined>,
  read: (configurationKey: string) => Effect.Effect<ProviderSecurityResult>,
) =>
  Effect.gen(function* () {
    const before = yield* authority;
    if (!before) return { report: null };
    const result = yield* read(before.configuration);
    const after = yield* authority;
    if (
      !after ||
      after.key !== before.key ||
      after.configuration !== before.configuration ||
      result.report?.runtimeId !== input.runtimeId ||
      result.report.modelId !== input.modelId
    )
      return { report: null };
    return result;
  });
