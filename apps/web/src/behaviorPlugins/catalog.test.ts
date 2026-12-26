import type { BehaviorSnapshot } from "@cafecode/contracts";
import { expect, it, vi } from "vitest";

import { createBehaviorStore } from "./catalog";
import { panelPlugin } from "./commands.test.fixture";

vi.mock("../environments/runtime", () => ({}));
vi.mock("../rpc/serverState", () => ({}));

const snapshot = (generation: number) => ({
  canManage: true,
  catalog: { generation, entries: [] },
});

it("shares a connection, clears commands on reconnect and discards late generations and retired callbacks", () => {
  const stop = vi.fn();
  const subscribeBehaviorPlugins = vi.fn<
    (
      receive: (value: BehaviorSnapshot) => void,
      options?: { onResubscribe?: () => void },
    ) => () => void
  >(() => stop);
  const store = createBehaviorStore({ subscribeBehaviorPlugins });
  const a = vi.fn();
  const b = vi.fn();
  const first = store.subscribe(a);
  const second = store.subscribe(b);
  expect(subscribeBehaviorPlugins).toHaveBeenCalledOnce();
  const [publish, options] = subscribeBehaviorPlugins.mock.calls[0]!;
  publish(snapshot(9));
  publish(snapshot(8));
  expect(store.read()).toEqual(snapshot(9));
  expect(b).toHaveBeenCalledOnce();
  first();
  expect(stop).not.toHaveBeenCalled();
  options?.onResubscribe?.();
  expect(store.read()).toBeNull();
  publish(snapshot(1));
  expect(store.read()).toEqual(snapshot(1));
  expect(a).toHaveBeenCalledOnce();
  second();
  expect(store.read()).toBeNull();
  expect(stop).toHaveBeenCalledOnce();

  const end = store.subscribe(b);
  subscribeBehaviorPlugins.mock.calls[1]![0](snapshot(2));
  publish(snapshot(10));
  options?.onResubscribe?.();
  expect(store.read()).toEqual(snapshot(2));
  end();
  expect(stop).toHaveBeenCalledTimes(2);
});

it("retains only active panel data on retries and never revives old controls or owner review", () => {
  const subscribeBehaviorPlugins = vi.fn<
    (
      receive: (value: BehaviorSnapshot) => void,
      options?: { onResubscribe?: () => void },
    ) => () => void
  >(() => vi.fn());
  const unwatch = vi.fn();
  const watch = vi.fn<(_: () => void) => () => void>(() => unwatch);
  let status: "connected" | "retrying" | "retired" = "connected";
  const store = createBehaviorStore(
    { subscribeBehaviorPlugins },
    { read: () => status, subscribe: watch },
  );
  const end = store.subscribe(vi.fn());
  const [publish, options] = subscribeBehaviorPlugins.mock.calls[0]!;
  const [changed] = watch.mock.calls[0]!;
  const { activationId: _activationId, ...legacy } = panelPlugin;
  const snapshot: BehaviorSnapshot = {
    canManage: true,
    catalog: {
      generation: 8,
      entries: [
        panelPlugin,
        { ...legacy, plugin: { ...legacy.plugin, id: "legacy" } },
        { ...legacy, plugin: { ...legacy.plugin, id: "disabled" }, enabled: false },
      ],
    },
  };
  publish(snapshot);
  const initial = store.readView()!;
  expect(initial.current()).toBe(true);
  status = "retrying";
  expect(initial.current()).toBe(false);
  changed();
  publish(snapshot);
  expect(store.read()).toBeNull();
  const pending = store.readView()!;
  expect(pending.current()).toBe(false);
  expect(pending.panels).toEqual({ generation: 8, entries: [panelPlugin] });
  status = "connected";
  changed();
  options?.onResubscribe?.();
  expect(store.readView()).toBe(pending);
  publish(snapshot);
  expect(store.readView()?.current()).toBe(true);
  expect(store.readView()?.session).toBe(initial.session);
  expect(store.read()).not.toBe(initial.live);
  expect(initial.current()).toBe(false);
  options?.onResubscribe?.();
  expect(store.readView()?.live).toBeNull();
  // A new server's first snapshot may have a lower generation.
  publish({ canManage: false, catalog: { generation: 0, entries: [], recovery: true } });
  expect(store.readView()?.panels.recovery).toBe(true);
  publish(snapshot);
  status = "retired";
  changed();
  expect(store.readView()).toBeNull();
  status = "connected";
  publish(snapshot);
  expect(store.readView()?.session).not.toBe(initial.session);
  end();
  expect(store.readView()).toBeNull();
  expect(unwatch).toHaveBeenCalledOnce();
});
