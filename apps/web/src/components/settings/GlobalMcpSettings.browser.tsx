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
  deleteGlobalMcp: vi.fn(),
  setGlobalMcpEnabled: vi.fn(),
  testGlobalMcp: vi.fn(),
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
  disconnectGlobalMcpOAuth: vi.fn(),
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
              ...(input.oauthClientId ? { oauthClientId: input.oauthClientId } : {}),
              ...(input.oauthClientSecret ? { oauthClientSecretConfigured: true } : {}),
              ...(input.oauthScope ? { oauthScope: input.oauthScope } : {}),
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
  });

  afterEach(async () => {
    await fixture.cleanup();
    setUiLocale(originalLocale);
  });

  it("auto-detects OAuth remote URL, starts sign-in, and completes manual callback", async () => {
    await mount();
    await expect.element(page.getByText("No MCP servers added yet.")).toBeVisible();

    await fixture.run(() => page.getByRole("button", { name: "Add server" }).click());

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

  it("auto-expands Advanced and saves OAuth client ID and client secret when dynamic registration is unsupported", async () => {
    harness.probeGlobalMcp.mockResolvedValue({
      reachable: true,
      authMode: "oauth",
      oauthDetected: true,
      oauthDynamicRegistrationSupported: false,
      suggestedName: null,
    });
    await mount();

    await fixture.run(() => page.getByRole("button", { name: "Add server" }).click());
    await fixture.run(() =>
      page.getByLabelText("URL, command, or JSON").fill("https://colaboratory.googleapis.com/mcp"),
    );

    await expect
      .element(page.getByText("Remote HTTP · OAuth 2.1 detected (client ID & secret required)"))
      .toBeVisible();
    await expect.element(page.getByLabelText("Server name")).toHaveValue("colaboratory");
    await expect.element(page.getByLabelText("OAuth client ID (optional)")).toBeVisible();
    await expect.element(page.getByLabelText("OAuth client secret (optional)")).toBeVisible();

    await fixture.run(() =>
      page
        .getByLabelText("OAuth client ID (optional)")
        .fill("colab-client.apps.googleusercontent.com"),
    );
    await fixture.run(() =>
      page.getByLabelText("OAuth client secret (optional)").fill("GOCSPX-colab-secret"),
    );

    await fixture.run(() => page.getByRole("button", { name: "Add & sign in" }).click());
    expect(harness.saveGlobalMcp).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "colaboratory",
        transport: "http",
        url: "https://colaboratory.googleapis.com/mcp",
        authMode: "oauth",
        oauthClientId: "colab-client.apps.googleusercontent.com",
        oauthClientSecret: "GOCSPX-colab-secret",
      }),
    );
  });
});
