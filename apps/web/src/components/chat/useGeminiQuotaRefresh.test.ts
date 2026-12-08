import { EnvironmentId, ProviderInstanceId } from "@cafecode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockEffectCleanups, mockSubscribeGeminiQuotaRefresh, mockRequireEnvironmentConnection } =
  vi.hoisted(() => ({
    mockEffectCleanups: [] as Array<() => void>,
    mockSubscribeGeminiQuotaRefresh: vi.fn(),
    mockRequireEnvironmentConnection: vi.fn(),
  }));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useEffect: (effect: () => void | (() => void)) => {
      const cleanup = effect();
      if (cleanup) {
        mockEffectCleanups.push(cleanup);
      }
    },
  };
});

vi.mock("../../environments/runtime", () => ({
  requireEnvironmentConnection: mockRequireEnvironmentConnection,
}));

import { useGeminiQuotaRefresh } from "./useGeminiQuotaRefresh";

describe("useGeminiQuotaRefresh", () => {
  let observerCallback:
    | ((
        entries: ReadonlyArray<
          Pick<IntersectionObserverEntry, "isIntersecting" | "intersectionRatio">
        >,
      ) => void)
    | undefined;
  let disconnectSpy: ReturnType<typeof vi.fn>;
  let observeSpy: ReturnType<typeof vi.fn>;
  let stopSubscriptionSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    observerCallback = undefined;
    disconnectSpy = vi.fn();
    observeSpy = vi.fn();
    stopSubscriptionSpy = vi.fn();

    mockSubscribeGeminiQuotaRefresh.mockReturnValue(stopSubscriptionSpy);
    mockRequireEnvironmentConnection.mockReturnValue({
      client: {
        server: {
          subscribeGeminiQuotaRefresh: mockSubscribeGeminiQuotaRefresh,
        },
      },
    });

    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: typeof observerCallback) {
          observerCallback = callback;
        }
        observe = observeSpy;
        disconnect = disconnectSpy;
      },
    );
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
  });

  afterEach(() => {
    while (mockEffectCleanups.length > 0) {
      mockEffectCleanups.pop()?.();
    }
    vi.unstubAllGlobals();
  });

  it("uses the latest entry in multi-entry intersection batches", () => {
    const container = {} as HTMLDivElement;
    const environmentId = EnvironmentId.make("environment-1");
    const instanceId = ProviderInstanceId.make("gemini");

    useGeminiQuotaRefresh({ current: container }, { environmentId, instanceId });

    expect(observeSpy).toHaveBeenCalledWith(container);
    expect(observerCallback).toBeTypeOf("function");

    // Batch ending in visible/intersecting starts the refresh subscription.
    observerCallback!([
      { isIntersecting: false, intersectionRatio: 0 },
      { isIntersecting: true, intersectionRatio: 1 },
    ]);
    expect(mockSubscribeGeminiQuotaRefresh).toHaveBeenCalledTimes(1);
    expect(mockSubscribeGeminiQuotaRefresh).toHaveBeenCalledWith(
      { instanceId },
      expect.any(Function),
      { retryNonTransportErrors: false },
    );
    expect(stopSubscriptionSpy).not.toHaveBeenCalled();

    // Batch ending in non-intersecting stops the active refresh subscription.
    observerCallback!([
      { isIntersecting: true, intersectionRatio: 1 },
      { isIntersecting: false, intersectionRatio: 0 },
    ]);
    expect(stopSubscriptionSpy).toHaveBeenCalledTimes(1);

    // An empty batch or zero intersection ratio remains unsubscribed.
    observerCallback!([
      { isIntersecting: true, intersectionRatio: 1 },
      { isIntersecting: true, intersectionRatio: 0 },
    ]);
    expect(mockSubscribeGeminiQuotaRefresh).toHaveBeenCalledTimes(1);

    // Re-entering visibility with a multi-entry batch starts a new subscription and cleanup stops it.
    observerCallback!([
      { isIntersecting: false, intersectionRatio: 0 },
      { isIntersecting: true, intersectionRatio: 0.5 },
    ]);
    expect(mockSubscribeGeminiQuotaRefresh).toHaveBeenCalledTimes(2);

    mockEffectCleanups.pop()?.();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(stopSubscriptionSpy).toHaveBeenCalledTimes(2);
  });
});
