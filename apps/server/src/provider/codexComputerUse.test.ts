// Native fixture needs exact executable modes, links and canonical bundle paths.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
// Test the host's path handling including bundle names with spaces.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { dirname, join } from "node:path";
import * as Effect from "effect/Effect";
import type { CodexAppServerClientShape } from "effect-codex-app-server/client";
import type { ClientRequestResponsesByMethod } from "effect-codex-app-server/rpc";
import { afterEach, describe, expect, it, vi } from "vitest";
import { redactCodexDesktopToolPayload } from "./archivedToolPrivacy.ts";
import {
  allowsComputerUseRegistration,
  computerUseRegistration,
  resolveComputerUse,
} from "./codexComputerUse.ts";
import {
  computerUseOptedIn,
  computerUsePaths,
  inspectCodexComputerUse,
} from "./codexComputerUseInstallation.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "computer use test-")));
  roots.push(home);
  return {
    home,
    systemApps: join(home, "system"),
    platform: "darwin" as const,
    verify: vi.fn(async (_file: string, _identifier: string) => true),
  };
}

const redactComputerCall = (title: unknown, tool = "js") =>
  redactCodexDesktopToolPayload({
    thread: {
      turns: [
        {
          items: [
            {
              type: "mcpToolCall",
              server: "cua_repl",
              tool,
              status: "completed",
              arguments: { title, code: "private script", text: "private keystrokes" },
              result: { isError: true, content: ["private screenshot"] },
            },
          ],
        },
      ],
    },
  });

describe("Codex Computer Use", () => {
  it("asks for effective project values only and preserves a disabled native registration", async () => {
    const replies: Partial<ClientRequestResponsesByMethod> = {
      "configRequirements/read": { requirements: null },
      "config/read": {
        config: { mcp_servers: { cua_repl: { enabled: false } }, features: {} },
        origins: {},
      },
    };
    const calls: Array<[string, unknown]> = [];
    const request: CodexAppServerClientShape["request"] = (method, params) => {
      calls.push([method, params]);
      const reply = replies[method];
      if (reply === undefined) return Effect.die("Unexpected preflight request");
      return Effect.succeed(reply);
    };
    const registration = computerUseRegistration({
      resources: "/app",
      helper: "/helper",
      supportHome: "/temporary",
    });
    const result = await Effect.runPromise(
      resolveComputerUse({
        prepared: { platform: "macos", registration, settingsPath: "/settings" },
        client: { request },
        platformOs: "macos",
        cwd: "/project/subdirectory",
      }),
    );
    // Native settings still block registration before any catalog lookup,
    // even when the new app server returns no setting provenance.
    expect(result).toBeUndefined();
    expect(calls).toEqual([
      ["configRequirements/read", undefined],
      ["config/read", { cwd: "/project/subdirectory", excludeOrigins: true }],
    ]);
  });

  it("never sends native Windows paths to a WSL or different-host app-server", async () => {
    let called = false;
    const registration = computerUseRegistration({
      resources: "/app",
      helper: "/helper",
      supportHome: "/temporary",
    });
    const result = await Effect.runPromise(
      resolveComputerUse({
        prepared: { platform: "windows", registration, settingsPath: "/settings" },
        client: {
          request: () => {
            called = true;
            return Effect.die("unexpected preflight");
          },
        },
        platformOs: "linux",
        cwd: "/project",
      }),
    );
    expect(result).toBeUndefined();
    expect(called).toBe(false);
  });

  it("is absent on other hosts and never runs a signature probe there", async () => {
    const host = await fixture();
    expect(await inspectCodexComputerUse({ ...host, platform: "linux" })).toBeUndefined();
    expect(host.verify).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "requires an intact native app, signed helper and each signed executable",
    async () => {
      const host = await fixture();
      const resources = join(host.home, "Applications/ChatGPT.app/Contents/Resources");
      const helper = join(host.home, ".codex/computer-use/Codex Computer Use.app");
      expect(await inspectCodexComputerUse(host)).toEqual({ status: "missing-app" });
      const paths = computerUsePaths(resources);
      for (const file of [
        paths.node,
        paths.cli,
        paths.repl,
        paths.launcher,
        ...["sky", "cua", "cua-repl"].map((name) =>
          join(paths.modules, "@oai", name, "package.json"),
        ),
      ]) {
        await fs.mkdir(dirname(file), { recursive: true });
        await fs.writeFile(file, "fixture", { mode: 0o755 });
      }
      expect(await inspectCodexComputerUse(host)).toEqual({ status: "missing-helper" });
      await fs.mkdir(helper, { recursive: true });
      host.verify.mockImplementation(
        async (_, identifier) => identifier !== "com.openai.sky.CUAService",
      );
      expect(await inspectCodexComputerUse(host)).toEqual({ status: "incompatible" });
      host.verify.mockReset().mockResolvedValue(true);
      expect(await inspectCodexComputerUse(host)).toEqual({
        status: "installed",
        resources,
        helper,
      });
      expect(host.verify.mock.calls.map(([, name]) => name)).toEqual([
        "com.openai.codex",
        "com.openai.sky.CUAService",
        "node",
        "node_repl",
        "codex",
      ]);
      await fs.rename(paths.launcher, paths.launcher + ".other");
      await fs.symlink(paths.launcher + ".other", paths.launcher);
      expect(await inspectCodexComputerUse(host)).toEqual({ status: "incompatible" });
    },
  );

  it("reads the exact saved profile on every opening and never infers consent", async () => {
    const { home } = await fixture();
    const settings = join(home, "settings.json");
    expect(await computerUseOptedIn(settings)).toBe(false);
    for (const [input, expected] of [
      ['{"mcpEnabled": true}', false],
      ['{"codexComputerUseEnabled": "true"}', false],
      ['{"codexComputerUseEnabled": true}', true],
      ['{"codexComputerUseEnabled": false}', false],
      ['{"codexComputerUseEnabled": true, "mcpEnabled": 123}', false],
      ['{"codexComputerUseEnabled": true', false],
    ] as const) {
      await fs.writeFile(settings, input);
      expect(await computerUseOptedIn(settings)).toBe(expected);
    }
  });

  it("preserves native registrations, disabled tools and managed restrictions", () => {
    const config = { mcp_servers: { node_repl: {} }, features: {} };
    expect(allowsComputerUseRegistration(config, null)).toBe(true);
    expect(
      allowsComputerUseRegistration(config, { computerUse: { allowPersistentApproval: false } }),
    ).toBe(false);
    expect(
      allowsComputerUseRegistration(
        {
          ...config,
          computer_use: { default_app_access: "deny" },
        },
        null,
      ),
    ).toBe(false);
    expect(
      allowsComputerUseRegistration(
        {
          ...config,
          computer_use: { macos: { bundle_ids: { "org.test.app": "deny" } } },
        },
        null,
      ),
    ).toBe(false);
    expect(allowsComputerUseRegistration({}, null)).toBe(false);
    for (const enabled of [false, true]) {
      expect(
        allowsComputerUseRegistration({ ...config, mcp_servers: { cua_repl: { enabled } } }, null),
      ).toBe(false);
    }
    expect(
      allowsComputerUseRegistration({ ...config, features: { computer_use: false } }, null),
    ).toBe(false);
    expect(
      allowsComputerUseRegistration(
        { ...config, plugins: { "unified-computer-use@openai-bundled": { enabled: false } } },
        null,
      ),
    ).toBe(false);
    expect(allowsComputerUseRegistration(config, { allowBrowserAndComputerUse: false })).toBe(
      false,
    );
    expect(
      allowsComputerUseRegistration(config, { featureRequirements: { computer_use: false } }),
    ).toBe(false);
  });

  it("keeps Windows foreground control subject to the provider’s app restrictions", () => {
    const config = { mcp_servers: {}, features: {} };
    const exe = { publisher_name: "Acme", product_name: "Editor", access: "deny" as const };
    expect(allowsComputerUseRegistration(config, null, "windows")).toBe(true);
    for (const windows of [{ aumids: { "Contoso.App!App": "deny" as const } }, { exes: [exe] }]) {
      expect(
        allowsComputerUseRegistration({ ...config, computer_use: { windows } }, null, "windows"),
      ).toBe(false);
    }
    expect(allowsComputerUseRegistration(config, { computerUse: { windows: {} } }, "windows")).toBe(
      false,
    );
    const paths = {
      node: "node.exe",
      repl: "node_repl.exe",
      cli: "codex.exe",
      launcher: "cua-repl.mjs",
      modules: "modules",
    };
    const registration = computerUseRegistration({
      platform: "win32",
      resources: "package",
      paths,
      helper: "verified-helper.exe",
      supportHome: "isolated",
    });
    expect(registration).toMatchObject({
      command: paths.node,
      args: [paths.launcher],
      env: {
        CUA_REPL_ENABLED_SURFACES: "computer",
        CUA_REPL_NODE_REPL_PATH: paths.repl,
        NODE_REPL_TRUSTED_CODE_PATHS: paths.modules,
        CODEX_CLI_PATH: paths.cli,
        OAI_SKY_WINDOWS_BIN: "verified-helper.exe",
        OAI_SKY_WINDOWS_API: "windows",
        SKY_CUA_NATIVE_PIPE: "0",
        CODEX_HOME: "isolated",
      },
    });
    expect(registration.env).not.toHaveProperty("SKY_CUA_SERVICE_PATH");
    expect(registration).not.toHaveProperty("default_tools_approval_mode");
  });

  it("keeps only the explicit bounded caption and failure bit even in nested history", () => {
    const safe = JSON.stringify(redactComputerCall("Checking the toolbar"));
    expect(safe).toContain("Checking the toolbar");
    expect(safe).toContain("Computer Use failed.");
    expect(safe).not.toContain("private");
    expect(JSON.stringify(redactComputerCall("Resetting private state", "js_reset"))).not.toContain(
      "private",
    );
    for (const title of [
      undefined,
      ["private"],
      { text: "private" },
      "Reading /Users/private/a",
      "Checking C:\\private",
      "Inspecting https://private.example",
      "Private\ntext",
      "Private\u202e",
      "x".repeat(121),
      "Bearer private",
      "Typing password private",
      "Testing sk-private",
      "await cua.getState()",
    ])
      expect(redactComputerCall(title)).toEqual(redactComputerCall(undefined));
  });

  it("uses only the desktop computer surface and a disposable CLI home", () => {
    const registration = computerUseRegistration({
      resources: "/App Resources",
      helper: "/Helper.app",
      supportHome: "/empty home",
    });
    expect(registration.command).toBe(join("/App Resources", "cua_node/bin/node"));
    expect(registration.args).toEqual([
      join("/App Resources", "cua_node/lib/node_modules/@oai/cua-repl/bin/cua-repl.mjs"),
    ]);
    expect(registration.env).toMatchObject({
      CUA_REPL_ENABLED_SURFACES: "computer",
      SKY_CUA_SERVICE_PATH: "/Helper.app",
      CODEX_HOME: "/empty home",
    });
    expect(registration.required).toBe(false);
    expect(registration).not.toHaveProperty("default_tools_approval_mode");
    expect(registration.enabled_tools).toEqual(["js", "js_reset", "turn_ended"]);
  });
});
