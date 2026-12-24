// @effect-diagnostics nodeBuiltinImport:off
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GlobalMcpServerName } from "@cafecode/contracts";
import { prepareDebugDataProfile } from "@cafecode/shared/dataProfileStorage";
import { afterEach, describe, expect, it } from "vitest";
import { GlobalMcpStore } from "./globalMcpStore.ts";

const tempDirs: Array<string> = [];

function makeStore() {
  const root = mkdtempSync(join(tmpdir(), "cafe-global-mcp-store-"));
  tempDirs.push(root);
  const stateDir = join(root, "userdata");
  const secretsDir = join(root, "secrets");
  return {
    root,
    stateDir,
    secretsDir,
    store: new GlobalMcpStore({ stateDir, secretsDir }),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("GlobalMcpStore", () => {
  it("reopens a Debug profile with encrypted MCP data while a provider holds its OAuth lock", async () => {
    const { root } = makeStore();
    await prepareDebugDataProfile(root);
    const stateDir = join(root, ".debug", "userdata");
    const paths = { stateDir, secretsDir: join(stateDir, "secrets") };
    const store = new GlobalMcpStore(paths);
    const saved = await store.save({
      name: GlobalMcpServerName.make("fixture"),
      enabled: true,
      transport: "http",
      url: "https://example.com/mcp",
      authMode: "oauth",
      headers: [],
    });
    await store.withOAuthLock(saved.id, async ({ updateOAuth }) => {
      await updateOAuth({
        tokens: { access_token: "fixture-token", token_type: "Bearer" },
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      await prepareDebugDataProfile(root);
    });
    await prepareDebugDataProfile(root);
    expect(await new GlobalMcpStore(paths).getResolved(saved.id)).toMatchObject({
      oauth: { tokens: { access_token: "fixture-token" } },
    });
  });

  it("encrypts sensitive env vars and headers outside global-mcp.json and redacts summaries", async () => {
    const { stateDir, secretsDir, store } = makeStore();

    const stdio = await store.save({
      name: GlobalMcpServerName.make("local_tools"),
      enabled: true,
      transport: "stdio",
      command: "node",
      args: ["server.js"],
      env: [
        { name: "PUBLIC_FLAG", value: "visible-value", sensitive: false },
        { name: "API_SECRET", value: "super-secret-env-token-123", sensitive: true },
      ],
    });
    const remote = await store.save({
      name: GlobalMcpServerName.make("linear"),
      enabled: true,
      disabledProviders: ["grok"],
      transport: "http",
      url: "https://mcp.linear.app/mcp",
      authMode: "headers",
      headers: [
        { name: "X-Workspace", value: "eng", sensitive: false },
        { name: "Authorization", value: "Bearer lin_api_secret_987654", sensitive: true },
      ],
    });

    // Summary redacts sensitive values while preserving non-sensitive ones.
    expect(stdio.transport).toBe("stdio");
    if (stdio.transport === "stdio") {
      expect(stdio.env).toEqual([
        { name: "PUBLIC_FLAG", value: "visible-value", sensitive: false },
        { name: "API_SECRET", value: "", sensitive: true, valueRedacted: true },
      ]);
    }
    expect(remote.transport).toBe("http");
    if (remote.transport === "http") {
      expect(remote.headers).toEqual([
        { name: "X-Workspace", value: "eng", sensitive: false },
        { name: "Authorization", value: "", sensitive: true, valueRedacted: true },
      ]);
    }

    // Plaintext secrets must not appear in global-mcp.json or raw encrypted vault files.
    const configRaw = readFileSync(join(stateDir, "global-mcp.json"), "utf8");
    expect(configRaw).toContain("visible-value");
    expect(configRaw).not.toContain("super-secret-env-token-123");
    expect(configRaw).not.toContain("lin_api_secret_987654");

    const vaultDir = join(secretsDir, "global-mcp");
    for (const file of readdirSync(vaultDir)) {
      const content = readFileSync(join(vaultDir, file)).toString("latin1");
      expect(content).not.toContain("super-secret-env-token-123");
      expect(content).not.toContain("lin_api_secret_987654");
    }

    if (process.platform !== "win32") {
      expect(statSync(join(stateDir, "global-mcp.json")).mode & 0o777).toBe(0o600);
      expect(statSync(vaultDir).mode & 0o777).toBe(0o700);
      expect(statSync(join(vaultDir, "key.bin")).mode & 0o777).toBe(0o600);
    }

    // Resolved records decrypt secrets and honor per-provider disablement.
    const forClaude = await store.listEnabledForProvider("claudeAgent");
    expect(forClaude.map((entry) => entry.name)).toEqual(["local_tools", "linear"]);
    const claudeStdio = forClaude[0]!;
    expect(claudeStdio.transport).toBe("stdio");
    if (claudeStdio.transport === "stdio") {
      expect(claudeStdio.env).toEqual({
        PUBLIC_FLAG: "visible-value",
        API_SECRET: "super-secret-env-token-123",
      });
      expect(claudeStdio.hasSensitiveEnv).toBe(true);
    }
    const claudeRemote = forClaude[1]!;
    expect(claudeRemote.transport).toBe("http");
    if (claudeRemote.transport === "http") {
      expect(claudeRemote.headers).toEqual({
        "X-Workspace": "eng",
        Authorization: "Bearer lin_api_secret_987654",
      });
      expect(claudeRemote.hasSensitiveHeaders).toBe(true);
    }

    const forGrok = await store.listEnabledForProvider("grok");
    expect(forGrok.map((entry) => entry.name)).toEqual(["local_tools"]);
  });

  it("preserves redacted secrets on edit and rejects case-insensitive duplicate names", async () => {
    const { store } = makeStore();
    const created = await store.save({
      name: GlobalMcpServerName.make("Linear"),
      enabled: true,
      transport: "http",
      url: "https://mcp.linear.app/mcp",
      authMode: "headers",
      headers: [{ name: "Authorization", value: "Bearer original-secret", sensitive: true }],
    });

    await expect(
      store.save({
        name: GlobalMcpServerName.make("linear"),
        enabled: true,
        transport: "http",
        url: "https://mcp.linear.app/mcp",
        authMode: "none",
        headers: [],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Edit server while keeping the redacted header intact.
    await store.save({
      id: created.id,
      name: GlobalMcpServerName.make("Linear"),
      enabled: true,
      disabledProviders: ["codex"],
      transport: "http",
      url: "https://mcp.linear.app/mcp",
      authMode: "headers",
      headers: [
        { name: "Authorization", value: "", sensitive: true, valueRedacted: true },
        { name: "X-Team", value: "core", sensitive: false },
      ],
    });

    const resolved = await store.getResolved(created.id);
    expect(resolved?.transport).toBe("http");
    if (resolved?.transport === "http") {
      expect(resolved.headers).toEqual({
        Authorization: "Bearer original-secret",
        "X-Team": "core",
      });
    }

    // Overwriting the sensitive header replaces the stored secret.
    await store.save({
      id: created.id,
      name: GlobalMcpServerName.make("Linear"),
      enabled: true,
      transport: "http",
      url: "https://mcp.linear.app/mcp",
      authMode: "headers",
      headers: [{ name: "Authorization", value: "Bearer rotated-secret", sensitive: true }],
    });
    const updated = await store.getResolved(created.id);
    if (updated?.transport === "http") {
      expect(updated.headers).toEqual({ Authorization: "Bearer rotated-secret" });
    }
  });

  it("clears OAuth tokens when URL or auth identity changes, but preserves them on benign edits", async () => {
    const { store } = makeStore();
    const saved = await store.save({
      name: GlobalMcpServerName.make("linear"),
      enabled: true,
      transport: "http",
      url: "https://mcp.linear.app/mcp",
      authMode: "oauth",
      headers: [],
    });

    await store.withOAuthLock(saved.id, async ({ updateOAuth }) => {
      await updateOAuth({
        tokens: {
          access_token: "at_1",
          token_type: "Bearer",
          refresh_token: "rt_1",
        },
        expiresAt: "2099-01-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
    });

    // Renaming and toggling disabled providers preserves OAuth state.
    const renamed = await store.save({
      id: saved.id,
      name: GlobalMcpServerName.make("linear_prod"),
      enabled: true,
      disabledProviders: ["gemini"],
      transport: "http",
      url: "https://mcp.linear.app/mcp",
      authMode: "oauth",
      headers: [],
    });
    expect(renamed.transport === "http" && renamed.oauthStatus).toBe("connected");

    // Changing URL resets OAuth state.
    const changedUrl = await store.save({
      id: saved.id,
      name: GlobalMcpServerName.make("linear_prod"),
      enabled: true,
      transport: "http",
      url: "https://mcp.other.example/mcp",
      authMode: "oauth",
      headers: [],
    });
    expect(changedUrl.transport === "http" && changedUrl.oauthStatus).toBe("signed_out");
    const resolvedAfterUrlChange = await store.getResolved(saved.id);
    expect(
      resolvedAfterUrlChange?.transport === "http" ? resolvedAfterUrlChange.oauth : "unexpected",
    ).toBeUndefined();
  });

  it("serializes cross-process OAuth lock and prevents save() from clobbering rotated tokens", async () => {
    const { stateDir, secretsDir, store: mainStore } = makeStore();
    const daemonStore = new GlobalMcpStore({ stateDir, secretsDir });

    const saved = await mainStore.save({
      name: GlobalMcpServerName.make("linear"),
      enabled: true,
      transport: "http",
      url: "https://mcp.linear.app/mcp",
      authMode: "oauth",
      headers: [],
    });

    const events: Array<string> = [];
    let releaseDaemonLock!: () => void;
    const daemonEntered = new Promise<void>((resolve) => {
      void daemonStore.withOAuthLock(saved.id, async ({ updateOAuth }) => {
        events.push("daemon:enter");
        resolve();
        await new Promise<void>((r) => {
          releaseDaemonLock = r;
        });
        await updateOAuth({
          tokens: {
            access_token: "rotated_access_token",
            token_type: "Bearer",
            refresh_token: "rotated_refresh_token",
          },
          expiresAt: "2099-01-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        });
        events.push("daemon:exit");
      });
    });

    await daemonEntered;

    // While daemon holds the OAuth lock, mainStore saves a config change.
    const savePromise = mainStore
      .save({
        id: saved.id,
        name: GlobalMcpServerName.make("linear"),
        enabled: true,
        disabledProviders: ["grok"],
        transport: "http",
        url: "https://mcp.linear.app/mcp",
        authMode: "oauth",
        headers: [],
      })
      .then((res) => {
        events.push("main:saved");
        return res;
      });

    // Release the daemon lock after mainStore has queued behind it.
    releaseDaemonLock();
    const updatedSummary = await savePromise;

    expect(events).toEqual(["daemon:enter", "daemon:exit", "main:saved"]);
    expect(updatedSummary.transport === "http" && updatedSummary.oauthStatus).toBe("connected");

    const resolved = await mainStore.getResolved(saved.id);
    expect(resolved?.transport).toBe("http");
    if (resolved?.transport === "http") {
      expect(resolved.oauth?.tokens?.access_token).toBe("rotated_access_token");
      expect(resolved.oauth?.tokens?.refresh_token).toBe("rotated_refresh_token");
      expect(resolved.disabledProviders).toEqual(["grok"]);
    }
  });

  it("isolates separate data-profile roots completely and removes vault data on delete", async () => {
    const debug = makeStore();
    const prod = makeStore();

    const saved = await debug.store.save({
      name: GlobalMcpServerName.make("debug_only"),
      enabled: true,
      transport: "stdio",
      command: "echo",
      args: ["hi"],
      env: [{ name: "SECRET", value: "debug-secret", sensitive: true }],
    });

    expect((await prod.store.listSummaries()).length).toBe(0);
    expect((await debug.store.listSummaries()).length).toBe(1);

    expect(await debug.store.delete(saved.id)).toBe(true);
    expect(await debug.store.delete(saved.id)).toBe(false);
    expect((await debug.store.listSummaries()).length).toBe(0);
    expect(await debug.store.getResolved(saved.id)).toBeUndefined();
  });

  it("encrypts oauthClientSecret in the vault, preserves it across OAuth updates, and clears grants on rotation", async () => {
    const { stateDir, secretsDir, store } = makeStore();
    const saved = await store.save({
      name: GlobalMcpServerName.make("colab"),
      enabled: true,
      transport: "http",
      url: "https://colaboratory.googleapis.com/mcp",
      authMode: "oauth",
      headers: [],
      oauthClientId: "colab-client.apps.googleusercontent.com",
      oauthClientSecret: "GOCSPX-super-secret-1",
      oauthScope: "https://www.googleapis.com/auth/colaboratory",
    });

    expect(saved.transport).toBe("http");
    if (saved.transport === "http") {
      expect(saved.oauthClientSecretConfigured).toBe(true);
    }

    // Secret must never appear in plaintext in global-mcp.json or raw vault files.
    const configRaw = readFileSync(join(stateDir, "global-mcp.json"), "utf8");
    expect(configRaw).not.toContain("GOCSPX-super-secret-1");
    for (const file of readdirSync(join(secretsDir, "global-mcp"))) {
      const raw = readFileSync(join(secretsDir, "global-mcp", file)).toString("latin1");
      expect(raw).not.toContain("GOCSPX-super-secret-1");
    }

    // Completing OAuth, benign edits (omitted oauthClientSecret), and clearOAuth must
    // all preserve the configured oauthClientSecret.
    await store.withOAuthLock(saved.id, async ({ updateOAuth }) => {
      await updateOAuth({
        tokens: { access_token: "at_colab_1", token_type: "Bearer", refresh_token: "rt_colab_1" },
        expiresAt: "2099-01-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
    });

    const benignEdit = await store.save({
      id: saved.id,
      name: GlobalMcpServerName.make("colab"),
      enabled: true,
      disabledProviders: ["grok"],
      transport: "http",
      url: "https://colaboratory.googleapis.com/mcp",
      authMode: "oauth",
      headers: [{ name: "x-goog-user-project", value: "my-gcp-project", sensitive: false }],
      oauthClientId: "colab-client.apps.googleusercontent.com",
      oauthScope: "https://www.googleapis.com/auth/colaboratory",
    });
    expect(benignEdit.transport === "http" && benignEdit.oauthStatus).toBe("connected");
    expect(benignEdit.transport === "http" && benignEdit.oauthClientSecretConfigured).toBe(true);

    const afterBenign = await store.getResolved(saved.id);
    expect(afterBenign?.transport).toBe("http");
    if (afterBenign?.transport === "http") {
      expect(afterBenign.oauthClientSecret).toBe("GOCSPX-super-secret-1");
      expect(afterBenign.oauth?.tokens?.access_token).toBe("at_colab_1");
    }

    // Disconnecting OAuth clears tokens while retaining the configured client secret.
    const disconnected = await store.clearOAuth(saved.id);
    expect(disconnected.transport === "http" && disconnected.oauthStatus).toBe("signed_out");
    expect(disconnected.transport === "http" && disconnected.oauthClientSecretConfigured).toBe(
      true,
    );
    const afterDisconnect = await store.getResolved(saved.id);
    if (afterDisconnect?.transport === "http") {
      expect(afterDisconnect.oauthClientSecret).toBe("GOCSPX-super-secret-1");
      expect(afterDisconnect.oauth).toBeUndefined();
    }

    // Rotating the secret invalidates any stored OAuth grant; explicit null clears the secret.
    await store.withOAuthLock(saved.id, async ({ updateOAuth }) => {
      await updateOAuth({
        tokens: { access_token: "at_colab_2", token_type: "Bearer" },
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
    });
    const rotated = await store.save({
      id: saved.id,
      name: GlobalMcpServerName.make("colab"),
      enabled: true,
      transport: "http",
      url: "https://colaboratory.googleapis.com/mcp",
      authMode: "oauth",
      headers: [],
      oauthClientId: "colab-client.apps.googleusercontent.com",
      oauthClientSecret: "GOCSPX-super-secret-2",
      oauthScope: "https://www.googleapis.com/auth/colaboratory",
    });
    expect(rotated.transport === "http" && rotated.oauthStatus).toBe("signed_out");
    const afterRotate = await store.getResolved(saved.id);
    if (afterRotate?.transport === "http") {
      expect(afterRotate.oauthClientSecret).toBe("GOCSPX-super-secret-2");
      expect(afterRotate.oauth).toBeUndefined();
    }

    const cleared = await store.save({
      id: saved.id,
      name: GlobalMcpServerName.make("colab"),
      enabled: true,
      transport: "http",
      url: "https://colaboratory.googleapis.com/mcp",
      authMode: "oauth",
      headers: [],
      oauthClientId: "colab-client.apps.googleusercontent.com",
      oauthClientSecret: null,
      oauthScope: "https://www.googleapis.com/auth/colaboratory",
    });
    expect(cleared.transport === "http" && cleared.oauthClientSecretConfigured).toBeUndefined();
    const afterClear = await store.getResolved(saved.id);
    if (afterClear?.transport === "http") {
      expect(afterClear.oauthClientSecret).toBeUndefined();
    }
  });
});
