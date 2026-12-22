/**
 * First-run onboarding logic.
 *
 * Pure helpers shared by the onboarding surface and the post-onboarding
 * "first run" hints. Kept free of React so the visibility rules can be unit
 * tested in isolation. State lives in client settings
 * (`onboardingCompleted`, `dismissedFirstRunHints`) so decisions survive
 * restarts and sync across devices.
 */

/** Stable keys persisted in `dismissedFirstRunHints`. */
export const FIRST_RUN_HINT_KEYS = {
  addFirstProject: "add-first-project",
} as const;

export type FirstRunHintKey = (typeof FIRST_RUN_HINT_KEYS)[keyof typeof FIRST_RUN_HINT_KEYS];

export type PrimarySessionRole = "owner" | "client" | null;

interface FirstRunOnboardingInput {
  readonly onboardingCompleted: boolean;
  readonly sessionRole: PrimarySessionRole;
}

/**
 * Whether the full-screen first-run onboarding gate should hold back the app.
 *
 * Only an owner session can persist `onboardingCompleted` on the server, so a
 * paired client session bypasses setup and enters the app directly without
 * marking the owner's unfinished setup as done. An unknown role (`null`, such
 * as an older server or a role that has not loaded yet) keeps the existing
 * setup behavior.
 */
export function shouldShowFirstRunOnboarding(input: FirstRunOnboardingInput): boolean {
  if (input.onboardingCompleted) {
    return false;
  }
  return input.sessionRole !== "client";
}

interface AddProjectHintInput {
  readonly onboardingCompleted: boolean;
  readonly dismissedHints: ReadonlyArray<string>;
  readonly projectCount: number;
}

/**
 * The "add your first project" nudge shows after onboarding is finished, while
 * the workspace still has no projects, and only until the user dismisses it.
 * Once a project exists the nudge is moot, so the count gate hides it even
 * before an explicit dismissal.
 */
export function shouldShowAddProjectHint(input: AddProjectHintInput): boolean {
  return (
    input.onboardingCompleted &&
    input.projectCount === 0 &&
    !input.dismissedHints.includes(FIRST_RUN_HINT_KEYS.addFirstProject)
  );
}

/**
 * Append a hint key to the dismissed list, de-duplicating so repeated
 * dismissals (X then action, or vice versa) don't grow the array.
 */
export function withDismissedHint(
  dismissedHints: ReadonlyArray<string>,
  key: FirstRunHintKey,
): ReadonlyArray<string> {
  if (dismissedHints.includes(key)) {
    return dismissedHints;
  }
  return [...dismissedHints, key];
}
