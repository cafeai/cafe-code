import { describe, expect, it } from "vitest";

import {
  FIRST_RUN_HINT_KEYS,
  shouldShowAddProjectHint,
  shouldShowFirstRunOnboarding,
  withDismissedHint,
} from "./firstRunOnboarding";

describe("shouldShowFirstRunOnboarding", () => {
  it("lets client sessions bypass incomplete first-run onboarding", () => {
    expect(
      shouldShowFirstRunOnboarding({
        onboardingCompleted: false,
        sessionRole: "client",
      }),
    ).toBe(false);
  });

  it("shows first-run onboarding for owner sessions and unknown roles when incomplete", () => {
    expect(
      shouldShowFirstRunOnboarding({
        onboardingCompleted: false,
        sessionRole: "owner",
      }),
    ).toBe(true);
    expect(
      shouldShowFirstRunOnboarding({
        onboardingCompleted: false,
        sessionRole: null,
      }),
    ).toBe(true);
  });

  it("hides first-run onboarding for every role once completed", () => {
    for (const sessionRole of ["owner", "client", null] as const) {
      expect(
        shouldShowFirstRunOnboarding({
          onboardingCompleted: true,
          sessionRole,
        }),
      ).toBe(false);
    }
  });
});

describe("shouldShowAddProjectHint", () => {
  it("stays hidden while onboarding is incomplete and shows once completed with no projects", () => {
    expect(
      shouldShowAddProjectHint({
        onboardingCompleted: false,
        dismissedHints: [],
        projectCount: 0,
      }),
    ).toBe(false);
    expect(
      shouldShowAddProjectHint({
        onboardingCompleted: true,
        dismissedHints: [],
        projectCount: 0,
      }),
    ).toBe(true);
    expect(
      shouldShowAddProjectHint({
        onboardingCompleted: true,
        dismissedHints: withDismissedHint([], FIRST_RUN_HINT_KEYS.addFirstProject),
        projectCount: 0,
      }),
    ).toBe(false);
  });
});
