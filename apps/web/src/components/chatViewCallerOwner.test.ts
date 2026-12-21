import { afterEach, describe, expect, it, vi, type TestContext } from "vitest";
import {
  createChatViewCallerOwner,
  type ChatViewCallerMountOptions,
} from "./chatViewCallerOwner.test.fixture";

const mountOptions: Omit<ChatViewCallerMountOptions, "lifecycle"> = {
  viewport: {
    name: "inert-owner",
    width: 1,
    height: 1,
    textTolerancePx: 0,
    attachmentTolerancePx: 0,
  },
  snapshot: {
    snapshotSequence: 0,
    projects: [],
    threads: [],
    updatedAt: "2026-10-24T00:00:00.000Z",
  },
};

/** Public hooks are exercised without aborting Vitest's enclosing test. Every
 * inert gate has a completion fallback, so a failed unit assertion cannot leave
 * its synthetic owner pending. These fallback joins are not positive evidence:
 * each case explicitly asserts its own observed completion/error below.
 */
function hooks(actual: TestContext, preaborted = false) {
  const controller = new AbortController();
  if (preaborted) controller.abort();
  const finished: Parameters<TestContext["onTestFinished"]>[0][] = [];
  const releases: (() => void)[] = [];
  actual.onTestFinished(async () => {
    for (const release of releases) release();
    controller.abort();
    await Promise.allSettled(finished.map((callback) => callback(actual)));
  });
  return {
    controller,
    context: {
      signal: controller.signal,
      onTestFinished: (callback) => {
        finished.push(callback);
      },
      onTestFailed: () => undefined,
    } satisfies Pick<TestContext, "signal" | "onTestFinished" | "onTestFailed">,
    gate<T>(fallback: T) {
      let resolve!: (value: T) => void;
      let reject!: (failure: unknown) => void;
      const promise = new Promise<T>((complete, refuse) => {
        resolve = complete;
        reject = refuse;
      });
      releases.push(() => resolve(fallback));
      return { promise, resolve, reject };
    },
    async finish() {
      for (const callback of finished) await callback(actual);
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("exact ChatView caller ownership", () => {
  it("refuses a preaborted body, mount and action without acquiring them", async (context) => {
    const h = hooks(context, true);
    const mount = vi.fn(async (_options: ChatViewCallerMountOptions) => ({ mounted: true }));
    const body = vi.fn(async () => undefined);
    const action = vi.fn(async () => undefined);
    const owner = createChatViewCallerOwner(h.context, mount, { label: "desk-preview" });
    await expect(owner.run(body)).rejects.toThrow("retired");
    expect(() => owner.mount(mountOptions)).toThrow("retired");
    await expect(owner.own("request", action)).rejects.toThrow("retired");
    await h.finish();
    expect(body).not.toHaveBeenCalled();
    expect(mount).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
  });

  it("joins the original admitted action before disposal and refuses a retired continuation", async (context) => {
    const h = hooks(context);
    const actionGate = h.gate(7);
    const admitted = h.gate(undefined);
    const releasing = h.gate(undefined);
    const order: string[] = [];
    const dispose = vi.fn(async () => {
      order.push("unmount");
    });
    const restore = vi.fn(() => {
      order.push("restore");
    });
    const owner = createChatViewCallerOwner(
      h.context,
      async (options) => {
        options.lifecycle?.ownCleanup(dispose);
        return { mounted: true };
      },
      {
        label: "pending-steer",
        beforeDrain: () => {
          order.push("release");
          releasing.resolve(undefined);
        },
        afterUnmount: restore,
      },
    );
    await owner.mount(mountOptions);
    const action = owner.own("request", () => {
      admitted.resolve(undefined);
      return actionGate.promise;
    });
    const observed = action.then(
      () => undefined,
      (failure: unknown) => failure,
    );
    await admitted.promise;
    h.controller.abort();
    const completion = owner.cleanup();
    await releasing.promise;
    expect(dispose).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
    const late = vi.fn(async () => undefined);
    await expect(owner.own("request", late)).rejects.toThrow("retired");
    expect(late).not.toHaveBeenCalled();
    actionGate.resolve(7);
    expect(await observed).toEqual(
      expect.objectContaining({ message: expect.stringContaining("retired") }),
    );
    await completion;
    await h.finish();
    expect(order).toEqual(["release", "unmount", "restore"]);
    expect(dispose).toHaveBeenCalledOnce();
    expect(restore).toHaveBeenCalledOnce();
  });

  it("retains a late mount and unmounts its exact result once after abort", async (context) => {
    const h = hooks(context);
    const rendered = h.gate({ native: "owned" });
    const entered = h.gate(undefined);
    const dispose = vi.fn(async () => undefined);
    let exactResult: { native: string } | undefined;
    const owner = createChatViewCallerOwner(
      h.context,
      async (options) => {
        options.lifecycle?.ownCleanup(async () => {
          exactResult = await rendered.promise;
          await dispose();
        });
        entered.resolve(undefined);
        return rendered.promise;
      },
      { label: "editor-promotion" },
    );
    const mounting = owner.mount(mountOptions);
    const observed = mounting.then(
      () => undefined,
      (failure: unknown) => failure,
    );
    await entered.promise;
    h.controller.abort();
    const completion = owner.cleanup();
    expect(dispose).not.toHaveBeenCalled();
    const nativeResult = { native: "exact-late-result" };
    rendered.resolve(nativeResult);
    expect(await observed).toEqual(
      expect.objectContaining({ message: expect.stringContaining("retired") }),
    );
    await completion;
    expect(exactResult).toBe(nativeResult);
    expect(dispose).toHaveBeenCalledOnce();
    expect(owner.cleanup()).toBe(completion);
  });

  it("releases only its held ACK before joining a mount that depends on it", async (context) => {
    const h = hooks(context);
    const acknowledgement = h.gate(undefined);
    const entered = h.gate(undefined);
    const order: string[] = [];
    const release = vi.fn(() => {
      order.push("release");
      acknowledgement.resolve(undefined);
    });
    const dispose = vi.fn(async () => {
      order.push("unmount");
    });
    const owner = createChatViewCallerOwner(
      h.context,
      async (options) => {
        options.lifecycle?.ownCleanup(dispose);
        entered.resolve(undefined);
        await acknowledgement.promise;
        order.push("mounted");
        return { mounted: true };
      },
      { label: "subagent-obsolete-ack", beforeDrain: release },
    );
    const mounting = owner.mount(mountOptions);
    const observed = mounting.then(
      () => undefined,
      (failure: unknown) => failure,
    );
    await entered.promise;
    const completion = owner.cleanup();
    expect(owner.cleanup()).toBe(completion);
    await completion;
    expect(await observed).toEqual(
      expect.objectContaining({ message: expect.stringContaining("retired") }),
    );
    expect(order).toEqual(["release", "mounted", "unmount"]);
    expect(release).toHaveBeenCalledOnce();
  });

  it("publishes cleanup before reentrant release and never replays disposal", async (context) => {
    const h = hooks(context);
    let reentrant: Promise<void> | undefined;
    const dispose = vi.fn(async () => undefined);
    const release: () => void = vi.fn(() => {
      reentrant = owner.cleanup();
    });
    const owner = createChatViewCallerOwner(
      h.context,
      async (options) => {
        options.lifecycle?.ownCleanup(dispose);
        options.lifecycle?.ownCleanup(dispose);
        return undefined;
      },
      { label: "subagent-already-canonical", beforeDrain: release },
    );
    await owner.mount(mountOptions);
    const completion = owner.cleanup();
    await completion;
    expect(reentrant).toBe(completion);
    await h.finish();
    expect(release).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("keeps an original late action rejection opaque after retirement", async (context) => {
    const h = hooks(context);
    const native = h.gate<unknown>(undefined);
    const failure = Object.freeze({ opaque: "late native action" });
    const owner = createChatViewCallerOwner(h.context, async () => undefined, {
      label: "pending-steer",
    });
    const action = owner.own("request", () => native.promise);
    const observed = action.then(
      () => undefined,
      (received: unknown) => received,
    );
    h.controller.abort();
    const completion = owner.cleanup();
    native.reject(failure);
    expect(await observed).toBe(failure);
    await completion;
  });

  it("does not restore an override before the exact native disposer settles", async (context) => {
    const h = hooks(context);
    const unmount = h.gate(undefined);
    const entered = h.gate(undefined);
    const restore = vi.fn(() => undefined);
    const owner = createChatViewCallerOwner(
      h.context,
      async (options) => {
        options.lifecycle?.ownCleanup(async () => {
          entered.resolve(undefined);
          await unmount.promise;
        });
        return undefined;
      },
      { label: "image-only-send", afterUnmount: restore },
    );
    await owner.mount(mountOptions);
    const completion = owner.cleanup();
    await entered.promise;
    expect(restore).not.toHaveBeenCalled();
    unmount.resolve(undefined);
    await completion;
    expect(restore).toHaveBeenCalledOnce();
  });

  it("continues cleanup stages and preserves all opaque failures without replacing the body failure", async (context) => {
    const h = hooks(context);
    const bodyFailure = Object.freeze({ opaque: "body" });
    const releaseFailure = Object.freeze({ opaque: "release" });
    const unmountFailure = Object.freeze({ opaque: "unmount" });
    const restoreFailure = Object.freeze({ opaque: "restore" });
    const order: string[] = [];
    const owner = createChatViewCallerOwner(
      h.context,
      async (options) => {
        options.lifecycle?.ownCleanup(async () => {
          order.push("unmount");
          throw unmountFailure;
        });
        return undefined;
      },
      {
        label: "reconnect-exhaustion",
        beforeDrain: () => {
          order.push("release");
          throw releaseFailure;
        },
        afterUnmount: () => {
          order.push("restore");
          throw restoreFailure;
        },
      },
    );
    await expect(
      owner.run(async () => {
        await owner.mount(mountOptions);
        throw bodyFailure;
      }),
    ).rejects.toBe(bodyFailure);
    const cleanupFailure = await owner.cleanup().then(
      () => undefined,
      (failure: unknown) => failure,
    );
    expect(cleanupFailure).toBeInstanceOf(AggregateError);
    expect(cleanupFailure).toEqual(
      expect.objectContaining({
        message: "Synthetic chat caller cleanup failed.",
        errors: [releaseFailure, unmountFailure, restoreFailure],
      }),
    );
    if (
      !cleanupFailure ||
      typeof cleanupFailure !== "object" ||
      !("errors" in cleanupFailure) ||
      !Array.isArray(cleanupFailure.errors)
    )
      throw new Error("Opaque cleanup failures missing.");
    expect(cleanupFailure.errors[0]).toBe(releaseFailure);
    expect(cleanupFailure.errors[1]).toBe(unmountFailure);
    expect(cleanupFailure.errors[2]).toBe(restoreFailure);
    await expect(h.finish()).rejects.toBe(cleanupFailure);
    expect(order).toEqual(["release", "unmount", "restore"]);
  });
});
