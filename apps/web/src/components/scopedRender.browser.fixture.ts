import type { ReactNode } from "react";
import type { TestContext } from "vitest";
import { render } from "vitest-browser-react";

/** Join the exact test's pending operations before the shared DOM reset. */
export function createScopedBrowserRender({
  signal,
  onTestFinished,
}: Pick<TestContext, "signal" | "onTestFinished">) {
  const pending = new Set<Promise<unknown>>();
  let mounting: ReturnType<typeof render> | undefined;
  let retirement: Promise<void> | undefined;

  const assertActive = () => {
    if (retirement || signal.aborted) throw new Error("Browser render fixture retired.");
  };
  const run = async <T>(start: () => Promise<T>): Promise<T> => {
    assertActive();
    const original = start();
    pending.add(original);
    try {
      const result = await original;
      assertActive();
      return result;
    } finally {
      pending.delete(original);
    }
  };
  const cleanup = () =>
    (retirement ??= Promise.resolve().then(async () => {
      signal.removeEventListener("abort", onAbort);
      await Promise.allSettled(pending);
      const view = await mounting?.catch(() => undefined);
      await view?.unmount();
    }));
  const onAbort = () => {
    void cleanup().catch(() => undefined);
  };
  onTestFinished(cleanup);
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();

  return {
    render: (children: ReactNode) =>
      run(() => {
        if (mounting) throw new Error("Browser fixture already owns a render.");
        return (mounting = render(children));
      }),
    run,
    cleanup,
  };
}
