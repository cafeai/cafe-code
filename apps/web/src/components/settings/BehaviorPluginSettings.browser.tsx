import "../../index.css";
import type {
  BehaviorCatalog,
  BehaviorEntry,
  BehaviorRequest,
  BehaviorResult,
  BehaviorRevision,
  BehaviorSnapshot,
} from "@cafecode/contracts";
import { beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { deferred } from "../../../test/deferred";
import { createScopedBrowserRender } from "../scopedRender.browser.fixture";
import { BehaviorPluginSettings } from "./BehaviorPluginSettings";

const harness = vi.hoisted(() => ({
  confirm: vi.fn<(message: string) => Promise<boolean>>(),
  manage: vi.fn<(request: BehaviorRequest) => Promise<BehaviorResult>>(),
  subscribe:
    vi.fn<
      (
        listener: (value: BehaviorSnapshot) => void,
        options?: { onResubscribe?: () => void },
      ) => () => void
    >(),
}));
vi.mock("../../environments/workspace", () => ({ useWorkspaceEnvironmentId: () => "primary" }));
vi.mock("../../rpc/serverState", () => ({
  useServerConfig: () => ({
    behaviorPlugins: 1,
    environment: { environmentId: "primary", label: "Local test server" },
  }),
}));
vi.mock("../../environments/runtime", () => {
  const client = {
    server: { manageBehaviorPlugins: harness.manage, subscribeBehaviorPlugins: harness.subscribe },
  };
  return {
    readEnvironmentConnection: () => ({ kind: "saved", client }),
    subscribeEnvironmentConnections: () => () => {},
    useSavedEnvironmentRuntimeStore: {
      getState: () => ({
        byId: { primary: { authState: "authenticated", connectionState: "connected" } },
      }),
      subscribe: () => () => {},
    },
  };
});
vi.mock("../../localApi", () => ({
  readLocalApi: () => ({ dialogs: { confirm: harness.confirm } }),
}));

const entry: BehaviorEntry = {
  digest: "c".repeat(64),
  enabled: false,
  plugin: {
    id: "compass",
    version: "1.0.0",
    name: "Compass",
    capabilities: ["commands.register", "panels.open"],
    policies: [],
    commands: [
      { id: "inspect", title: "Inspect chat", action: { kind: "openPanel", panelId: "inspector" } },
    ],
    panels: [
      {
        id: "inspector",
        title: "Inspector",
        blocks: [{ type: "fact", label: "Status", fact: "status" }],
      },
    ],
  },
};

const button = (name: string) => page.getByRole("button", { name, exact: true });
const active: BehaviorEntry = {
  ...entry,
  enabled: true,
  activationId: "00000000-1234-4000-8000-000000000001",
};
const replacement: BehaviorRevision = {
  digest: "d".repeat(64),
  plugin: {
    ...entry.plugin,
    version: "2.0.0",
    capabilities: ["prompts.admit", "usage.read"],
    commands: [],
    panels: [],
    policies: [
      {
        id: "rule",
        operations: ["start"],
        when: [
          {
            fact: "quota",
            window: "primary",
            limitId: "usage",
            op: "gte",
            value: 90,
            maxAgeSeconds: 60,
          },
        ],
        onUnknown: "deny",
      },
    ],
  },
};

beforeEach(() => {
  harness.manage.mockReset();
  harness.confirm.mockReset();
  harness.subscribe.mockReset();
});

const upload = () =>
  page.getByLabelText("Server plugin file").upload(new File(["zip"], "compass.zip"));

function serve(catalog: BehaviorCatalog) {
  harness.subscribe.mockImplementation((listener) => {
    listener({ canManage: true, catalog });
    return () => {};
  });
  harness.manage.mockResolvedValue({
    kind: "review",
    generation: catalog.generation,
    revision: replacement,
  });
}

function saveNext(catalog: BehaviorCatalog) {
  harness.manage.mockImplementationOnce(async () => {
    harness.subscribe.mock.calls[0]![0]({ canManage: true, catalog });
    return { kind: "saved", catalog };
  });
}

it("reviews without activating, confirms each grant, rejects late confirmation and handles remote recovery", async (context) => {
  const fixture = createScopedBrowserRender(context);
  const stopped = vi.fn();
  harness.subscribe.mockImplementation((listener) => {
    listener({ canManage: true, catalog: { generation: 1, entries: [] } });
    return stopped;
  });
  harness.manage.mockImplementation(async (request) => {
    if (request.kind === "review") return { kind: "review", generation: 1, revision: entry };
    const next = {
      generation: request.generation + 1,
      entries: [{ ...entry, enabled: request.kind === "enable" }],
    };
    harness.subscribe.mock.calls[0]![0]({ canManage: true, catalog: next });
    return { kind: "saved", catalog: next };
  });
  await fixture.render(<BehaviorPluginSettings />);
  const click = (name: string) => fixture.run(() => button(name).click());
  await expect.element(button("Import server ZIP")).toBeVisible();
  await fixture.run(upload);
  await expect.element(page.getByText("compass.zip")).toBeVisible();
  await expect.element(page.getByText("Show panels")).toBeVisible();
  expect(harness.manage.mock.calls).toEqual([[{ kind: "review", archiveBase64: "emlw" }]]);
  await click("Install plugin");
  await expect.element(button("Enable")).toBeVisible();
  expect(harness.manage).toHaveBeenLastCalledWith({
    kind: "install",
    archiveBase64: "emlw",
    digest: entry.digest,
    generation: 1,
  });
  harness.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await click("Enable");
  await expect.element(button("Enable")).toBeEnabled();
  expect(harness.manage).toHaveBeenCalledTimes(2);
  const confirmation = harness.confirm.mock.calls[0]![0];
  for (const value of [entry.digest, "compass", "1.0.0", "Local test server", "Show panels"])
    expect(confirmation).toContain(value);
  await click("Enable");
  await expect.element(button("Disable all")).toBeVisible();
  expect(harness.manage).toHaveBeenLastCalledWith({
    kind: "enable",
    id: "compass",
    digest: entry.digest,
    generation: 2,
  });
  await click("Disable all");
  await expect.element(button("Enable")).toBeVisible();
  const pending = deferred<boolean>();
  harness.confirm.mockReturnValueOnce(pending.promise);
  await click("Enable");
  const publish = harness.subscribe.mock.calls[0]![0];
  publish({ canManage: true, catalog: { generation: 5, entries: [entry] } });
  pending.resolve(true);
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Server plugins changed. Review the current version and try again.");
  expect(harness.manage).toHaveBeenCalledTimes(4);
  publish({ canManage: false, catalog: { generation: 6, entries: [] } });
  await expect.element(button("Import server ZIP")).not.toBeInTheDocument();
  publish({ canManage: false, catalog: { generation: 7, recovery: true, entries: [] } });
  await expect.element(page.getByText(/in recovery mode/)).toBeVisible();
  await fixture.cleanup();
  expect(stopped).toHaveBeenCalledOnce();
});

it("displays each native program and requires a second confirmation tied to the reviewed digest", async (context) => {
  const fixture = createScopedBrowserRender(context);
  const native: BehaviorEntry = {
    ...entry,
    plugin: {
      ...entry.plugin,
      capabilities: [...entry.plugin.capabilities, "providers.register", "terminal.open"],
      panels: [{ id: "inspector", title: "Inspector", blocks: [{ type: "terminal" }] }],
      drivers: [
        {
          id: "compass",
          protocol: "acp",
          name: "Compass ACP",
          executable: "/opt/compass",
          args: ["--acp"],
          models: [{ id: "local", name: "Local" }],
        },
      ],
    },
  };
  harness.subscribe.mockImplementation((listener) => {
    listener({ canManage: true, runtime: 1, catalog: { generation: 3, entries: [native] } });
    return () => {};
  });
  await fixture.render(<BehaviorPluginSettings />);
  await expect.element(page.getByText("Native access")).toBeVisible();
  await expect.element(page.getByText(/\/opt\/compass/)).toBeVisible();
  harness.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await fixture.run(() => button("Enable").click());
  expect(harness.manage).not.toHaveBeenCalled();
  const risk = harness.confirm.mock.calls[1]![0];
  for (const value of ["assigned prompts", "start a shell", native.digest])
    expect(risk).toContain(value);
  harness.confirm.mockResolvedValue(true);
  harness.manage.mockResolvedValue({ kind: "error", reason: "changed" });
  await fixture.run(() => button("Enable").click());
  expect(harness.manage).toHaveBeenCalledWith({
    kind: "enable",
    runtime: 1,
    id: "compass",
    generation: 3,
    digest: entry.digest,
    nativeApproval: entry.digest,
  });
});

it("reviews an active update, preserves it on cancellation and confirms the new grant in one request", async (context) => {
  const fixture = createScopedBrowserRender(context);
  serve({ generation: 3, entries: [active] });
  await fixture.render(<BehaviorPluginSettings />);
  await fixture.run(upload);
  await expect.element(page.getByText(/Version 1.0.0 stays enabled/)).toBeVisible();
  await expect.element(page.getByText(/Missing or outdated quota readings/)).toBeVisible();
  harness.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const update = () => button("Update and enable").click();
  await fixture.run(update);
  await expect.element(button("Update and enable")).toBeEnabled();
  await expect.element(button("Disable")).toBeVisible();
  expect(harness.manage.mock.calls).toEqual([[{ kind: "review", archiveBase64: "emlw" }]]);
  const confirmation = harness.confirm.mock.calls[0]![0];
  for (const value of [
    "compass",
    "1.0.0",
    "2.0.0",
    "Local test server",
    "Block prompts",
    "Check reported quota",
    replacement.digest,
  ])
    expect(confirmation).toContain(value);
  expect(confirmation).not.toContain("Show panels");
  saveNext({
    generation: 4,
    entries: [
      { ...replacement, enabled: true, activationId: "00000000-1234-4000-8000-000000000002" },
    ],
  });
  await fixture.run(update);
  expect(harness.confirm).toHaveBeenCalledTimes(2);
  expect(harness.manage).toHaveBeenCalledTimes(2);
  expect(harness.manage).toHaveBeenLastCalledWith({
    kind: "replaceActive",
    generation: 3,
    previousDigest: active.digest,
    digest: replacement.digest,
    archiveBase64: "emlw",
  });
  await expect.element(button("Update and enable")).not.toBeInTheDocument();
  await expect.element(button("Disable")).toBeVisible();
});

it("rejects a confirmation after a session change even if the catalog generation is unchanged", async (context) => {
  const fixture = createScopedBrowserRender(context);
  const catalog = { generation: 3, entries: [active] };
  serve(catalog);
  await fixture.render(<BehaviorPluginSettings />);
  await fixture.run(upload);
  const pending = deferred<boolean>();
  harness.confirm.mockReturnValueOnce(pending.promise);
  await fixture.run(() => button("Update and enable").click());
  expect(harness.confirm).toHaveBeenCalledOnce();
  harness.subscribe.mock.calls[0]![0]({ canManage: true, catalog });
  pending.resolve(true);
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Server plugins changed. Review the current version and try again.");
  await expect.element(button("Cancel")).toBeEnabled();
  await expect.element(button("Update and enable")).toBeDisabled();
  await expect.element(page.getByText(/Version 1.0.0 stays enabled/)).not.toBeInTheDocument();
  expect(harness.manage).toHaveBeenCalledOnce();
});

it("forgets a pending local review when management authority lapses", async (context) => {
  const fixture = createScopedBrowserRender(context);
  const catalog = { generation: 3, entries: [active] };
  serve(catalog);
  await fixture.render(<BehaviorPluginSettings />);
  await fixture.run(upload);
  await expect.element(button("Update and enable")).toBeEnabled();
  const publish = harness.subscribe.mock.calls[0]![0];
  publish({ canManage: false, catalog });
  await expect.element(button("Import server ZIP")).not.toBeInTheDocument();
  publish({ canManage: true, catalog });
  await expect.element(button("Import server ZIP")).toBeVisible();
  expect(page.getByText("compass.zip").query()).toBeNull();
  expect(harness.manage).toHaveBeenCalledOnce();
});

it("refuses to deactivate a legacy grant but still replaces an already disabled package", async (context) => {
  const fixture = createScopedBrowserRender(context);
  serve({ generation: 3, entries: [{ ...entry, enabled: true }] });
  await fixture.render(<BehaviorPluginSettings />);
  await fixture.run(upload);
  await expect.element(button("Update and enable")).toBeDisabled();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent(
      "Update the server to replace an enabled plugin without disabling it first.",
    );
  await fixture.run(() => button("Cancel").click());
  expect(harness.manage).toHaveBeenCalledOnce();
  saveNext({ generation: 4, entries: [entry] });
  await fixture.run(() => button("Disable").click());
  await expect.element(button("Enable")).toBeVisible();
  harness.manage.mockResolvedValueOnce({ kind: "review", generation: 4, revision: replacement });
  await fixture.run(upload);
  await expect.element(button("Replace plugin")).toBeEnabled();
  saveNext({ generation: 5, entries: [{ ...replacement, enabled: false }] });
  await fixture.run(() => button("Replace plugin").click());
  expect(harness.manage).toHaveBeenLastCalledWith({
    kind: "install",
    generation: 4,
    digest: replacement.digest,
    archiveBase64: "emlw",
  });
  await expect.element(button("Enable")).toBeVisible();
  expect(harness.confirm).not.toHaveBeenCalled();
});

it("warns the owner, protects suspended IDs, revokes dormant approvals and confirms removal", async (context) => {
  const fixture = createScopedBrowserRender(context);
  const suspended = [
    { id: "compass", digest: entry.digest, granted: true, reason: "unsupported" },
    { id: "broken", digest: "a".repeat(64), granted: false, reason: "corrupt" },
  ] as const;
  serve({ generation: 3, entries: [], suspended });
  await fixture.render(<BehaviorPluginSettings />);
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Suspended plugins are inactive. Their rules cannot block prompts.");
  await expect.element(page.getByText(/compatible server version will enable/)).toBeVisible();
  await expect.element(page.getByText(/Remove this damaged plugin/)).toBeVisible();
  await fixture.run(upload);
  await expect.element(button("Install plugin")).toBeDisabled();
  await expect.element(page.getByText(/Remove the suspended plugin compass/)).toBeVisible();
  await fixture.run(() => button("Cancel").click());
  const disabled = { ...suspended[0], granted: false };
  saveNext({ generation: 4, entries: [], suspended: [disabled, suspended[1]] });
  await fixture.run(() => button("Disable all").click());
  expect(harness.manage).toHaveBeenLastCalledWith({ kind: "disableAll", generation: 3 });
  await expect.element(button("Disable all")).not.toBeInTheDocument();
  await expect.element(page.getByText(/does not support this plugin/)).toBeVisible();
  harness.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const remove = () => button("Remove broken").click();
  await fixture.run(remove);
  expect(harness.confirm).toHaveBeenCalledWith(
    "Remove broken from Local test server for everyone?",
  );
  expect(harness.manage).toHaveBeenCalledTimes(2);
  saveNext({ generation: 5, entries: [], suspended: [disabled] });
  await fixture.run(remove);
  expect(harness.manage).toHaveBeenLastCalledWith({
    kind: "remove",
    generation: 4,
    id: "broken",
    digest: suspended[1].digest,
  });
  await expect.element(button("Remove broken")).not.toBeInTheDocument();
  harness.subscribe.mock.calls[0]![0]({
    canManage: false,
    catalog: { generation: 5, entries: [], suspended },
  });
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  await expect.element(button("Remove compass")).not.toBeInTheDocument();
});

for (const mode of ["light", "dark"]) {
  for (const scale of [80, 130]) {
    it(
      "keeps revision details and controls reachable at narrow widths in " +
        mode +
        " at " +
        scale +
        "%",
      async (context) => {
        const fixture = createScopedBrowserRender(context);
        const root = document.documentElement;
        const oldFont = root.style.fontSize;
        const oldMode = root.classList.contains("dark");
        const { innerWidth, innerHeight } = window;
        context.onTestFinished(async () => {
          root.style.fontSize = oldFont;
          root.classList.toggle("dark", oldMode);
          await page.viewport(innerWidth, innerHeight);
        });
        root.classList.toggle("dark", mode === "dark");
        root.style.fontSize = scale + "%";
        await fixture.run(() => page.viewport(340, 780));
        serve({
          generation: 3,
          entries: [{ ...active, plugin: { ...entry.plugin, name: "x".repeat(80) } }],
          suspended: [
            { id: "x".repeat(64), digest: "a".repeat(64), reason: "unsupported", granted: true },
          ],
        });
        const view = await fixture.render(<BehaviorPluginSettings />);
        expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
        await fixture.run(() => page.getByText("Package details").click());
        await expect.element(page.getByText(/SHA-256/)).toBeVisible();
        await fixture.run(upload);
        await expect.element(button("Update and enable")).toBeEnabled();
        await expect.element(page.getByText(/Missing or outdated quota readings/)).toBeVisible();
        const card = view.container.querySelector<HTMLElement>('[data-slot="settings-card"]')!;
        expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1);
        for (const button of card.querySelectorAll("button")) {
          expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(
            card.getBoundingClientRect().right + 1,
          );
        }
      },
    );
  }
}
