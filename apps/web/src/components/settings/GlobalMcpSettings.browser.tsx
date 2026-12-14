vi.mock("~/environments/workspace", () => ({
  useWorkspaceEnvironmentId: () => "test-local",
  useIsSavedRemoteEnvironment: () => false,
}));
import "../../index.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  GLOBAL_MCP_PROVIDER_KINDS,
  GlobalMcpServerId,
  ThreadId,
  GlobalMcpServerName,
  type GlobalMcpListResult,
  type GlobalMcpProbeResult,
  type GlobalMcpSaveInput,
  type GlobalMcpServerSummary,
  type GlobalMcpTestResult,
} from "@cafecode/contracts";
import { getUiLocale, setUiLocale } from "@cafecode/shared/i18n";
import { ownNotificationFixture } from "../notificationFixture.test.fixture";
import { ComposerConnectors } from "../chat/ComposerConnectors";
import type { ConnectorContext } from "./ConnectorList";
import { GlobalMcpSettings } from "./GlobalMcpSettings";

const harness = vi.hoisted(() => ({
  backendUrl: "http://127.0.0.1:3774/",
  openExternal: vi.fn<(_url: string) => Promise<void>>(),
  listGlobalMcp:
    vi.fn<(input?: Pick<ConnectorContext, "session">) => Promise<GlobalMcpListResult>>(),
  saveGlobalMcp: vi.fn<(input: GlobalMcpSaveInput) => Promise<GlobalMcpServerSummary>>(),
  deleteGlobalMcp: vi.fn<(input: { id: string }) => Promise<{ deleted: boolean }>>(),
  setGlobalMcpEnabled:
    vi.fn<(input: { id: string; enabled: boolean }) => Promise<GlobalMcpServerSummary>>(),
  testGlobalMcp: vi.fn<(input: { id: string }) => Promise<GlobalMcpTestResult>>(),
  probeGlobalMcp: vi.fn<(input: { url: string }) => Promise<GlobalMcpProbeResult>>(),
  startGlobalMcpOAuth: vi.fn<
    (input: { id: string; callbackOrigin?: string }) => Promise<{
      authorizationUrl: string;
      callbackUrl: string;
      state: string;
    }>
  >(),
  completeGlobalMcpOAuth:
    vi.fn<(input: { id: string; callbackInput: string }) => Promise<GlobalMcpServerSummary>>(),
  disconnectGlobalMcpOAuth: vi.fn<(input: { id: string }) => Promise<GlobalMcpServerSummary>>(),
  servers: [] as Array<GlobalMcpServerSummary>,
  canManage: true,
}));

vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({ shell: { openExternal: harness.openExternal } }),
}));

vi.mock("~/environments/runtime", () => ({
  getEnvironmentHttpBaseUrl: () => harness.backendUrl,
  requireEnvironmentConnection: () => ({
    client: {
      server: {
        listGlobalMcp: harness.listGlobalMcp,
        saveGlobalMcp: harness.saveGlobalMcp,
        deleteGlobalMcp: harness.deleteGlobalMcp,
        setGlobalMcpEnabled: harness.setGlobalMcpEnabled,
        testGlobalMcp: harness.testGlobalMcp,
        probeGlobalMcp: harness.probeGlobalMcp,
        startGlobalMcpOAuth: harness.startGlobalMcpOAuth,
        completeGlobalMcpOAuth: harness.completeGlobalMcpOAuth,
        disconnectGlobalMcpOAuth: harness.disconnectGlobalMcpOAuth,
      },
    },
  }),
}));

const NOW = "2026-12-01T00:00:00.000Z";
const originalLocale = getUiLocale();
let fixture: ReturnType<typeof ownNotificationFixture>;

function mount(picker?: NonNullable<ConnectorContext["session"]>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return fixture.mount(
    <QueryClientProvider client={client}>
      {picker ? (
        <ComposerConnectors
          environmentId={EnvironmentId.make("test-local")}
          provider={ProviderDriverKind.make("codex")}
          displayName="Codex Personal"
          instanceId={ProviderInstanceId.make(picker.instanceId)}
          connected
          threadId={picker.threadId}
          session={{
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make(picker.instanceId),
            status: "ready",
            orchestrationStatus: "ready",
            createdAt: NOW,
            updatedAt: NOW,
            subagentRuntimeId: picker.runtimeId,
          }}
        />
      ) : (
        <GlobalMcpSettings />
      )}
    </QueryClientProvider>,
  );
}

function makeHttpServer(
  overrides: Partial<Extract<GlobalMcpServerSummary, { transport: "http" }>> = {},
): Extract<GlobalMcpServerSummary, { transport: "http" }> {
  return {
    id: GlobalMcpServerId.make("srv_1"),
    name: GlobalMcpServerName.make("example"),
    enabled: true,
    disabledProviders: [],
    createdAt: NOW,
    updatedAt: NOW,
    transport: "http",
    url: "https://mcp.example.com/mcp",
    authMode: "oauth",
    headers: [],
    oauthStatus: "signed_out",
    oauthExpiresAt: null,
    oauthHasRefreshToken: false,
    oauthLastError: null,
    ...overrides,
  };
}

describe("GlobalMcpSettings", () => {
  beforeEach((context) => {
    fixture = ownNotificationFixture(context);
    setUiLocale("en");
    vi.clearAllMocks();
    harness.backendUrl = "http://127.0.0.1:3774/";
    harness.canManage = true;
    harness.servers = [];
    harness.openExternal.mockResolvedValue(undefined);
    harness.probeGlobalMcp.mockResolvedValue({
      reachable: true,
      authMode: "oauth",
      oauthDetected: true,
      suggestedName: null,
    });
    harness.listGlobalMcp.mockImplementation(async () => ({
      canManage: harness.canManage,
      servers: [...harness.servers],
    }));
    harness.saveGlobalMcp.mockImplementation(async (input) => {
      const next =
        input.transport === "http"
          ? makeHttpServer({
              id: input.id ?? GlobalMcpServerId.make(`srv_${harness.servers.length + 1}`),
              name: input.name,
              enabled: input.enabled,
              disabledProviders: [...(input.disabledProviders ?? [])],
              url: input.url,
              authMode: input.authMode,
              headers: input.headers,
            })
          : {
              id: input.id ?? GlobalMcpServerId.make(`srv_${harness.servers.length + 1}`),
              name: input.name,
              enabled: input.enabled,
              disabledProviders: [...(input.disabledProviders ?? [])],
              createdAt: NOW,
              updatedAt: NOW,
              transport: "stdio" as const,
              command: input.command,
              args: input.args,
              env: input.env,
            };
      harness.servers = [...harness.servers.filter((item) => item.id !== next.id), next];
      return next;
    });
    harness.setGlobalMcpEnabled.mockImplementation(async ({ id, enabled }) => {
      harness.servers = harness.servers.map((item) =>
        item.id === id ? { ...item, enabled } : item,
      );
      return harness.servers.find((item) => item.id === id)!;
    });
    harness.deleteGlobalMcp.mockImplementation(async ({ id }) => {
      harness.servers = harness.servers.filter((item) => item.id !== id);
      return { deleted: true };
    });
    harness.startGlobalMcpOAuth.mockResolvedValue({
      authorizationUrl: "https://auth.example.com/oauth/authorize?state=abc",
      callbackUrl: "http://127.0.0.1:3774/api/mcp/oauth/callback",
      state: "abc",
    });
    harness.completeGlobalMcpOAuth.mockImplementation(async ({ id }) => {
      harness.servers = harness.servers.map((item) =>
        item.id === id && item.transport === "http"
          ? { ...item, oauthStatus: "connected", oauthHasRefreshToken: true }
          : item,
      );
      return harness.servers.find((item) => item.id === id)!;
    });
    harness.disconnectGlobalMcpOAuth.mockImplementation(async ({ id }) => {
      harness.servers = harness.servers.map((item) =>
        item.id === id && item.transport === "http"
          ? { ...item, oauthStatus: "signed_out", oauthHasRefreshToken: false }
          : item,
      );
      return harness.servers.find((item) => item.id === id)!;
    });
    harness.testGlobalMcp.mockImplementation(async ({ id }) => ({
      status: "connected",
      tools: [
        { name: "list_issues", description: "List issues" },
        { name: "create_issue", description: "Create issue" },
      ],
      toolsTruncated: false,
      oauthDetected: false,
      error: null,
      server: harness.servers.find((item) => item.id === id)!,
    }));
  });

  afterEach(async () => {
    await fixture.cleanup();
    setUiLocale(originalLocale);
  });

  it("distinguishes live revisions and reviews connector setup for the selected provider before saving", async () => {
    const session = {
      threadId: ThreadId.make("thread-1"),
      runtimeId: "00da3e48-58d5-4c6c-b704-2f631f8e4a21",
      instanceId: "codex-personal",
    };
    const current = makeHttpServer({ oauthStatus: "connected" });
    const changed = makeHttpServer({
      id: GlobalMcpServerId.make("srv_2"),
      name: GlobalMcpServerName.make("calendar"),
      oauthStatus: "connected",
    });
    harness.servers = [current, changed];
    // Keep the opening snapshot fixed through the post-save refetch. Newly
    // saved servers cannot become available in an existing provider session.
    harness.listGlobalMcp.mockImplementation(async () => ({
      canManage: true,
      servers: [...harness.servers],
      sessionSelection: [
        { id: current.id, updatedAt: current.updatedAt },
        { id: changed.id, updatedAt: "2026-11-30T00:00:00.000Z" },
      ],
    }));
    await mount(session);
    expect(harness.listGlobalMcp).not.toHaveBeenCalled();
    await fixture.run(() => page.getByRole("button", { name: "Connectors", exact: true }).click());

    const button = (name: string | RegExp) => page.getByRole("button", { name });
    const click = (name: string | RegExp) => fixture.run(() => button(name).click());
    await expect.element(button("This chat")).toHaveAttribute("aria-pressed", "true");
    expect(harness.listGlobalMcp).toHaveBeenCalledWith({ session });
    await expect.element(button(/example\s*In session/)).toBeVisible();
    await expect.element(button(/calendar\s*Update pending/)).toBeVisible();

    // The catalogue opens a review form. Simply browsing must not sign in,
    // run commands or mutate the user's existing server configuration.
    await click("Browse");
    await expect.element(button(/^Linear/)).toBeVisible();
    expect(harness.probeGlobalMcp).not.toHaveBeenCalled();
    await click(/^Linear/);
    const input = page.getByLabelText("URL, command, or JSON");
    await expect.element(input).toHaveValue("https://mcp.linear.app/mcp");
    await expect.element(page.getByRole("checkbox", { name: "Codex" })).toBeChecked();
    await expect.element(page.getByRole("checkbox", { name: "Claude" })).not.toBeChecked();
    await click("Cancel");
    await click("Paste setup");
    await fixture.run(() =>
      input.fill(
        JSON.stringify({
          mcpServers: { notes: { command: "notes-mcp", args: ["--stdio"] } },
        }),
      ),
    );
    await expect.element(page.getByLabelText("Server name")).toHaveValue("notes");
    expect(harness.saveGlobalMcp).not.toHaveBeenCalled();
    expect(harness.setGlobalMcpEnabled).not.toHaveBeenCalled();
    expect(harness.deleteGlobalMcp).not.toHaveBeenCalled();

    await click("Add server");
    await expect.element(button(/notes\s*Outside session/)).toBeVisible();
    expect(harness.saveGlobalMcp).toHaveBeenCalledTimes(1);
    expect(harness.saveGlobalMcp).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "notes",
        transport: "stdio",
        command: "notes-mcp",
        args: ["--stdio"],
        disabledProviders: GLOBAL_MCP_PROVIDER_KINDS.filter((kind) => kind !== "codex"),
      }),
    );
    expect(harness.testGlobalMcp).not.toHaveBeenCalled();
    expect(harness.startGlobalMcpOAuth).not.toHaveBeenCalled();
    expect(harness.openExternal).not.toHaveBeenCalled();
  });

  it("auto-detects OAuth remote URL, signs in on add, tests tools, toggles, and deletes", async () => {
    await mount();
    await expect.element(page.getByText("No MCP servers added yet.")).toBeVisible();

    // Only one Add server button exists on the page, and Advanced stays collapsed initially.
    expect(page.getByRole("button", { name: /Add .*server/i }).elements()).toHaveLength(1);
    await fixture.run(() => page.getByRole("button", { name: "Add server" }).click());
    // Settings keeps the global defaults, while composer setup selects just the current provider.
    await expect.element(page.getByRole("checkbox", { name: "Claude" })).toBeChecked();
    await expect.element(page.getByRole("checkbox", { name: "Codex" })).toBeChecked();
    await expect
      .element(page.getByRole("button", { name: "Advanced" }))
      .toHaveAttribute("aria-expanded", "false");

    // Paste a remote URL -> auto-fills name, probes auth, and upgrades CTA to "Add & sign in".
    await fixture.run(() =>
      page.getByLabelText("URL, command, or JSON").fill("https://mcp.example.com/mcp"),
    );
    await expect.element(page.getByText("Remote HTTP · OAuth 2.1 sign-in detected")).toBeVisible();
    await expect.element(page.getByLabelText("Server name")).toHaveValue("example");
    await fixture.run(() => page.getByRole("button", { name: "Add & sign in" }).click());

    expect(harness.saveGlobalMcp).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "example",
        transport: "http",
        url: "https://mcp.example.com/mcp",
        authMode: "oauth",
      }),
    );
    expect(harness.startGlobalMcpOAuth).toHaveBeenCalledWith({
      id: "srv_1",
      callbackOrigin: "http://127.0.0.1:3774",
    });
    expect(harness.openExternal).toHaveBeenCalledWith(
      "https://auth.example.com/oauth/authorize?state=abc",
    );

    // Complete via manual callback URL fallback.
    await fixture.run(() =>
      page
        .getByLabelText("Manual callback URL or code (optional)")
        .fill("http://127.0.0.1:3774/api/mcp/oauth/callback?code=c1&state=abc"),
    );
    await fixture.run(() => page.getByRole("button", { name: "Complete" }).click());
    await expect.element(page.getByText("Connected (OAuth)")).toBeVisible();

    // Test connection and verify discovered tool names appear.
    await fixture.run(() => page.getByRole("button", { name: "Test" }).click());
    await expect.element(page.getByText("list_issues")).toBeVisible();
    await expect.element(page.getByText("create_issue")).toBeVisible();

    // Toggle server disabled, sign out, and delete server.
    await fixture.run(() => page.getByRole("switch", { name: "Enable example" }).click());
    expect(harness.setGlobalMcpEnabled).toHaveBeenCalledWith({ id: "srv_1", enabled: false });
    await fixture.run(() => page.getByRole("button", { name: "Sign out" }).click());
    expect(harness.disconnectGlobalMcpOAuth).toHaveBeenCalledWith({ id: "srv_1" });
    await expect.element(page.getByText("list_issues")).not.toBeInTheDocument();
    await fixture.run(() => page.getByRole("button", { name: "Delete example" }).click());
    expect(harness.deleteGlobalMcp).toHaveBeenCalledWith({ id: "srv_1" });
    await expect.element(page.getByText("No MCP servers added yet.")).toBeVisible();
  });

  it("keeps the confirmed prefix of a batch visible without retrying uncertain writes", async () => {
    await mount();
    harness.saveGlobalMcp
      .mockResolvedValueOnce(makeHttpServer({ name: GlobalMcpServerName.make("docs") }))
      .mockRejectedValueOnce(new Error("lost acknowledgement"));
    await fixture.run(() => page.getByRole("button", { name: "Add server" }).click());
    await fixture.run(() =>
      page.getByLabelText("URL, command, or JSON").fill(
        JSON.stringify({
          mcpServers: {
            docs: { url: "https://mcp.example.com/docs" },
            tasks: { command: "tasks" },
            notes: { command: "notes" },
          },
        }),
      ),
    );
    await fixture.run(() => page.getByRole("button", { name: "Import 3 servers" }).click());
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Saved", { exact: true })).toBeVisible();
    await expect.element(dialog.getByText("Unconfirmed", { exact: true })).toBeVisible();
    await expect.element(dialog.getByText("Not attempted", { exact: true })).toBeVisible();
    await expect
      .element(dialog.getByRole("button", { name: "Import 3 servers" }))
      .not.toBeInTheDocument();
    expect(harness.saveGlobalMcp).toHaveBeenCalledTimes(2);
  });
  it("auto-detects local stdio commands, static header URLs, and pasted JSON in the single input", async () => {
    await mount();

    // 1) Local stdio command auto-detection.
    await fixture.run(() => page.getByRole("button", { name: "Add server" }).click());
    await fixture.run(() =>
      page
        .getByLabelText("URL, command, or JSON")
        .fill("npx -y @modelcontextprotocol/server-filesystem /tmp"),
    );
    await expect.element(page.getByLabelText("Server name")).toHaveValue("filesystem");
    await fixture.run(() =>
      page.getByRole("dialog").getByRole("button", { name: "Add server" }).click(),
    );
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(harness.saveGlobalMcp).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "filesystem",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
      }),
    );

    // 2) Static API key header auto-detection.
    harness.probeGlobalMcp.mockResolvedValueOnce({
      reachable: true,
      authMode: "headers",
      oauthDetected: false,
      suggestedName: null,
    });
    await fixture.run(() => page.getByRole("button", { name: "Add server" }).click());
    await fixture.run(() =>
      page.getByLabelText("URL, command, or JSON").fill("https://api.service.example/mcp"),
    );
    await expect.element(page.getByLabelText("Authorization header")).toBeVisible();
    await fixture.run(() => page.getByLabelText("Authorization header").fill("Bearer secret-123"));
    await fixture.run(() =>
      page.getByRole("dialog").getByRole("button", { name: "Add server" }).click(),
    );
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(harness.saveGlobalMcp).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "service",
        transport: "http",
        authMode: "headers",
        headers: [{ name: "Authorization", value: "Bearer secret-123", sensitive: true }],
      }),
    );

    // 3) Pasted JSON snippet in the same input box.
    await fixture.run(() => page.getByRole("button", { name: "Add server" }).click());
    await fixture.run(() =>
      page.getByLabelText("URL, command, or JSON").fill(
        JSON.stringify({
          mcpServers: {
            docs: { url: "https://mcp.docs.example/mcp" },
          },
        }),
      ),
    );
    await fixture.run(() =>
      page.getByRole("dialog").getByRole("button", { name: "Add server" }).click(),
    );
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(harness.saveGlobalMcp).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "docs",
        transport: "http",
        url: "https://mcp.docs.example/mcp",
        authMode: "oauth",
      }),
    );
  });

  it("shows an owner-only notice without management controls for non-owner viewers", async () => {
    harness.canManage = false;
    harness.servers = [];
    await mount();
    await expect
      .element(
        page.getByText(
          "Only an owner connection over a secure transport can view or manage global MCP servers.",
        ),
      )
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Add server" })).not.toBeInTheDocument();
  });
});
