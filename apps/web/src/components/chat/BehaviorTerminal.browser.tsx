import "../../index.css";
import "@xterm/xterm/css/xterm.css";
import { EnvironmentId, type BehaviorEntry, type BehaviorTerminalEvent } from "@cafecode/contracts";
import { setUiLocale } from "@cafecode/shared/i18n";
import { afterEach, beforeEach, expect, it, vi, type TestContext } from "vitest";
import { page, userEvent } from "vitest/browser";
import BehaviorTerminal from "../../behaviorPlugins/BehaviorTerminal";
import { useBehaviorView } from "../../behaviorPlugins/catalog";
import { applyInterfaceScalePercent } from "../../interfaceScale";
import type { WsRpcClient } from "../../rpc/wsRpcClient";
import { createScopedBrowserRender } from "../scopedRender.browser.fixture";

const server = vi.hoisted(() => ({
  openBehaviorTerminal: vi.fn<WsRpcClient["server"]["openBehaviorTerminal"]>(),
  controlBehaviorTerminal: vi.fn<WsRpcClient["server"]["controlBehaviorTerminal"]>(),
}));
vi.mock("../../behaviorPlugins/catalog", () => ({ useBehaviorView: vi.fn() }));
vi.mock("../../rpc/serverState", () => ({
  useServerConfig: () => ({
    behaviorRuntime: 1,
    environment: { platform: { os: "darwin" } },
  }),
}));
vi.mock("../../environments/runtime", () => {
  const client = { server };
  return { readEnvironmentConnection: () => ({ client }) };
});

const entry: BehaviorEntry = {
  digest: "d".repeat(64),
  enabled: true,
  activationId: "6b09be37-631e-4337-9362-46eac8388755",
  plugin: {
    id: "hatch",
    name: "Hatch",
    version: "1.0.0",
    capabilities: ["commands.register", "panels.open", "terminal.open"],
    policies: [],
    commands: [{ id: "open", title: "Open", action: { kind: "openPanel", panelId: "shell" } }],
    panels: [{ id: "shell", title: "Shell", blocks: [{ type: "terminal" }] }],
  },
};
const environmentId = EnvironmentId.make("local");
const sessionId = "00701903-7cb7-4d39-aba1-93be4fab4e85";
const session = Symbol();
const root = document.documentElement;
const fontSize = root.style.fontSize;
const dark = root.classList.contains("dark");
const unsubscribe = vi.fn();
const commands = () => server.controlBehaviorTerminal.mock.calls.map(([c]) => c.command);
const publish = (canManage = true, generation = 1, installed = entry) => {
  const catalog = { generation, entries: [installed] };
  vi.mocked(useBehaviorView).mockReturnValue({
    session,
    panels: catalog,
    live: { canManage, catalog },
    current: () => true,
  });
};

beforeEach(() => {
  setUiLocale("en");
  unsubscribe.mockReset();
  server.openBehaviorTerminal.mockReset().mockImplementation((_, event) => {
    event({ kind: "ready", sessionId });
    return unsubscribe;
  });
  server.controlBehaviorTerminal.mockReset().mockResolvedValue(true);
  publish();
});
afterEach(() => {
  root.style.fontSize = fontSize;
  root.classList.toggle("dark", dark);
});
const start = () => page.getByRole("button", { name: "Start terminal", exact: true });
const stop = () => page.getByRole("button", { name: "Stop terminal", exact: true });
const fixture = (context: TestContext) => {
  const f = createScopedBrowserRender(context);
  return {
    ...f,
    view: ({ active = true, width = 410, threadId = "test" } = {}) => (
      <div
        data-terminal-panel=""
        style={{ display: "flex", flexDirection: "column", width, height: 440 }}
      >
        <BehaviorTerminal
          entry={entry}
          environmentId={environmentId}
          panelId="shell"
          threadId={threadId}
          active={active}
        />
      </div>
    ),
    launch: async () => {
      await f.run(() => start().click());
      await vi.waitFor(() => {
        expect(document.activeElement?.classList.contains("xterm-helper-textarea")).toBe(true);
      });
      const call = server.openBehaviorTerminal.mock.calls.at(-1);
      if (!call) throw new Error("Terminal did not start.");
      return { input: call[0], emit: call[1], disconnect: call[2] };
    },
  };
};

for (const [theme, scale] of [
  ["light", 80],
  ["dark", 130],
] as const) {
  it(`launches only on demand, paints text safely and resizes at ${scale}% in ${theme} mode`, async (context) => {
    expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
    root.classList.toggle("dark", theme === "dark");
    applyInterfaceScalePercent(scale);
    const f = fixture(context);
    const screen = await f.render(f.view());
    expect(server.openBehaviorTerminal).not.toHaveBeenCalled();
    const { input, emit } = await f.launch();
    expect(input).toEqual({
      environmentId,
      threadId: "test",
      activationId: entry.activationId,
      digest: entry.digest,
      id: entry.plugin.id,
      panelId: "shell",
      cols: expect.any(Number),
      rows: expect.any(Number),
    });
    expect(input.cols).toBeGreaterThan(10);
    emit({ kind: "output", sequence: 1, data: "<i>literal</i>" });
    await vi.waitFor(() => {
      expect(commands()).toContainEqual({ kind: "ack", output: 1 });
      expect(document.querySelector(".xterm-rows")?.textContent).toContain("<i>literal</i>");
    });
    expect(document.querySelector(".xterm-rows i")).toBeNull();
    await f.run(() => userEvent.keyboard("ok{Enter}"));
    await vi.waitFor(() =>
      expect(
        commands()
          .flatMap((c) => (c.kind === "input" ? [c.data] : []))
          .join(""),
      ).toBe("ok\r"),
    );
    await f.run(() => screen.rerender(f.view({ width: 295 })));
    await vi.waitFor(() =>
      expect(commands().some((c) => c.kind === "resize" && c.cols < input.cols)).toBe(true),
    );
    const panel = document.querySelector<HTMLElement>("[data-terminal-panel]")!;
    expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
    await f.run(() => stop().click());
    await expect.element(start()).toBeEnabled();
    expect(commands().at(-1)).toEqual({ kind: "stop" });
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(document.querySelector(".xterm")).toBeNull();
  });
}

it("retires a background or revoked activation and rejects late data after a disconnect", async (context) => {
  const f = fixture(context);
  publish(false);
  const screen = await f.render(f.view());
  await expect.element(start()).toBeDisabled();
  publish();
  await f.run(() => screen.rerender(f.view()));
  const first = await f.launch();
  publish(true, 2);
  await f.run(() => screen.rerender(f.view({ width: 400 })));
  expect(unsubscribe).not.toHaveBeenCalled();
  await f.run(() => screen.rerender(f.view({ active: false })));
  await expect.element(start()).toBeDisabled();
  expect(unsubscribe).toHaveBeenCalledOnce();
  await f.run(() => screen.rerender(f.view()));
  expect(server.openBehaviorTerminal).toHaveBeenCalledOnce();
  const next = await f.launch();
  const stale: BehaviorTerminalEvent = { kind: "output", sequence: 1, data: "private" };
  first.emit(stale);
  expect(document.querySelector(".xterm-rows")?.textContent).not.toContain("private");
  next.disconnect();
  await expect.element(start()).toBeEnabled();
  expect(unsubscribe).toHaveBeenCalledTimes(2);
  const last = await f.launch();
  publish(true, 4, { ...entry, activationId: "00000000-1234-4000-8000-000000000001" });
  await f.run(() => screen.rerender(f.view()));
  await expect.element(start()).toBeDisabled();
  last.emit(stale);
  expect(unsubscribe).toHaveBeenCalledTimes(3);
  expect(commands().filter((c) => c.kind === "stop")).toHaveLength(2);
  expect(document.querySelector(".xterm")).toBeNull();
});

it("stops on an out-of-order frame and allows explicit recovery without leaking content", async (context) => {
  const f = fixture(context);
  const screen = await f.render(f.view());
  const first = await f.launch();
  first.emit({ kind: "output", sequence: 2, data: "private" });
  await expect.element(start()).toBeEnabled();
  expect(document.body.textContent).not.toContain("private");
  expect(unsubscribe).toHaveBeenCalledOnce();
  await f.launch();
  await f.run(() => screen.rerender(f.view({ threadId: "other" })));
  expect(unsubscribe).toHaveBeenCalledTimes(2);
  await f.launch();
  await f.cleanup();
  expect(unsubscribe).toHaveBeenCalledTimes(3);
});
