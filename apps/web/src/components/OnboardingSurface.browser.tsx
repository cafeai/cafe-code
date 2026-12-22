import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createScopedBrowserRender } from "./scopedRender.browser.fixture";

type SessionRole = "owner" | "client" | null;

const fixture = vi.hoisted(() => ({
  hydrated: true,
  onboardingCompleted: false,
  bootstrapSkeletonShown: false,
  role: null as SessionRole,
  roleListeners: new Set<() => void>(),
  settingsListeners: new Set<() => void>(),
  onboardingRenderCount: 0,
}));

function setRole(role: SessionRole) {
  if (fixture.role === role) {
    return;
  }
  fixture.role = role;
  for (const listener of fixture.roleListeners) {
    listener();
  }
}

function setSettingsState(next: {
  readonly hydrated?: boolean;
  readonly onboardingCompleted?: boolean;
}) {
  if (next.hydrated !== undefined) {
    fixture.hydrated = next.hydrated;
  }
  if (next.onboardingCompleted !== undefined) {
    fixture.onboardingCompleted = next.onboardingCompleted;
  }
  for (const listener of fixture.settingsListeners) {
    listener();
  }
}

vi.mock("~/environments/primary/auth", () => ({
  getPrimarySessionRole: () => fixture.role,
  subscribePrimarySessionRole: (listener: () => void) => {
    fixture.roleListeners.add(listener);
    return () => {
      fixture.roleListeners.delete(listener);
    };
  },
}));

vi.mock("~/hooks/useSettings", () => ({
  useClientSettingsHydrated: () =>
    useSyncExternalStore(
      (listener) => {
        fixture.settingsListeners.add(listener);
        return () => {
          fixture.settingsListeners.delete(listener);
        };
      },
      () => fixture.hydrated,
    ),
  useSettings: <T,>(selector: (settings: { readonly onboardingCompleted: boolean }) => T): T =>
    useSyncExternalStore(
      (listener) => {
        fixture.settingsListeners.add(listener);
        return () => {
          fixture.settingsListeners.delete(listener);
        };
      },
      () => selector({ onboardingCompleted: fixture.onboardingCompleted }),
    ),
}));

vi.mock("./InitialBackendBootstrapSurface", () => ({
  StartupSkeleton: ({ animateIn }: { readonly animateIn?: boolean }) => (
    <div data-animate-in={String(Boolean(animateIn))} data-testid="startup-skeleton">
      Loading
    </div>
  ),
  useStartupSkeletonShown: () => fixture.bootstrapSkeletonShown,
}));

vi.mock("./OnboardingScreen", () => ({
  OnboardingScreen: () => {
    fixture.onboardingRenderCount += 1;
    return <div data-testid="onboarding-screen">Setup</div>;
  },
}));

import { OnboardingSurface } from "./OnboardingSurface";

let activeFixture: ReturnType<typeof createScopedBrowserRender> | undefined;

beforeEach(() => {
  fixture.hydrated = true;
  fixture.onboardingCompleted = false;
  fixture.bootstrapSkeletonShown = false;
  fixture.role = null;
  fixture.roleListeners.clear();
  fixture.settingsListeners.clear();
  fixture.onboardingRenderCount = 0;
});

afterEach(async () => {
  const owned = activeFixture;
  activeFixture = undefined;
  await owned?.cleanup();
  vi.restoreAllMocks();
});

describe("OnboardingSurface", () => {
  it("lets a client session enter the app without showing setup", async (context) => {
    fixture.role = "client";
    fixture.onboardingCompleted = false;
    activeFixture = createScopedBrowserRender(context);
    const screen = await activeFixture.render(
      <OnboardingSurface>
        <div data-testid="app-shell">App</div>
      </OnboardingSurface>,
    );

    expect(screen.container.querySelector('[data-testid="app-shell"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-testid="onboarding-screen"]')).toBeNull();
    expect(fixture.onboardingRenderCount).toBe(0);
    expect(fixture.onboardingCompleted).toBe(false);
  });

  it("shows first-run setup for an owner session while onboarding is incomplete", async (context) => {
    fixture.role = "owner";
    fixture.onboardingCompleted = false;
    activeFixture = createScopedBrowserRender(context);
    const screen = await activeFixture.render(
      <OnboardingSurface>
        <div data-testid="app-shell">App</div>
      </OnboardingSurface>,
    );

    expect(screen.container.querySelector('[data-testid="onboarding-screen"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-testid="app-shell"]')).toBeNull();
  });

  it("keeps showing first-run setup when the session role is unknown", async (context) => {
    fixture.role = null;
    fixture.onboardingCompleted = false;
    activeFixture = createScopedBrowserRender(context);
    const screen = await activeFixture.render(
      <OnboardingSurface>
        <div data-testid="app-shell">App</div>
      </OnboardingSurface>,
    );

    expect(screen.container.querySelector('[data-testid="onboarding-screen"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-testid="app-shell"]')).toBeNull();
  });

  it("transitions into the app when a client role arrives after initial render", async (context) => {
    fixture.role = null;
    fixture.onboardingCompleted = false;
    activeFixture = createScopedBrowserRender(context);
    const screen = await activeFixture.render(
      <OnboardingSurface>
        <div data-testid="app-shell">App</div>
      </OnboardingSurface>,
    );

    await expect.element(screen.getByTestId("onboarding-screen")).toBeVisible();

    setRole("client");

    await expect.element(screen.getByTestId("app-shell")).toBeVisible();
    expect(screen.container.querySelector('[data-testid="onboarding-screen"]')).toBeNull();
    expect(fixture.onboardingCompleted).toBe(false);
  });

  it("does not flash setup when settings hydrate for an already-known client role", async (context) => {
    fixture.hydrated = false;
    fixture.role = "client";
    fixture.onboardingCompleted = false;
    activeFixture = createScopedBrowserRender(context);
    const screen = await activeFixture.render(
      <OnboardingSurface>
        <div data-testid="app-shell">App</div>
      </OnboardingSurface>,
    );

    await expect.element(screen.getByTestId("startup-skeleton")).toBeVisible();

    setSettingsState({ hydrated: true, onboardingCompleted: false });

    await expect.element(screen.getByTestId("app-shell")).toBeVisible();
    expect(fixture.onboardingRenderCount).toBe(0);
  });
});
