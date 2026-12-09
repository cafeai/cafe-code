import { expect, it } from "vitest";
import {
  BootstrapHttpError,
  getServerSecondFactorChallengeReason,
  isServerSecondFactorChallenge,
} from "./auth";

it.each([
  [401, "two-factor-required", true],
  [401, "two-factor-invalid", true],
  [429, "two-factor-locked", true],
  [403, "two-factor-required", false],
  [500, "two-factor-required", false],
  [401, undefined, false],
] as const)(
  "qualifies only an explicit second-factor response (%s, %s)",
  (status, reason, expected) => {
    const error = new BootstrapHttpError({ status, reason, message: "synthetic" });
    expect(isServerSecondFactorChallenge(error)).toBe(expected);
    expect(getServerSecondFactorChallengeReason(error)).toBe(expected ? reason : null);
  },
);

it("does not infer a challenge from error prose or an unowned object", () => {
  const proseError = new Error("Enter an authenticator code or recovery code.");
  expect(isServerSecondFactorChallenge(proseError)).toBe(false);
  expect(getServerSecondFactorChallengeReason(proseError)).toBeNull();
  const plainObject = {
    _tag: "BootstrapHttpError",
    status: 401,
    reason: "two-factor-required",
  };
  expect(isServerSecondFactorChallenge(plainObject)).toBe(false);
  expect(getServerSecondFactorChallengeReason(plainObject)).toBeNull();
});
