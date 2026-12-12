// Native fixture needs exact executable modes, links and canonical bundle paths.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
// Test the host's path handling including bundle names with spaces.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { dirname, join } from "node:path";
import * as Effect from "effect/Effect";
import type { V2McpServerToolCallParams } from "effect-codex-app-server/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  allowsComputerUseRegistration,
  computerUseRegistration,
  makeComputerUseCleanup,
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

describe("Codex Computer Use", () => {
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

  it("cleans only the exact admitted native turn once and interrupts remaining work on close", async () => {
    const calls: V2McpServerToolCallParams[] = [];
    const cleanup = makeComputerUseCleanup((params) =>
      Effect.sync(() => {
        calls.push(params);
        return { isError: false };
      }),
    );
    const item = { type: "mcpToolCall", server: "cua_repl", tool: "js" };
    cleanup.started("root", "old", { ...item, server: "other" });
    await Effect.runPromise(cleanup.finish("root", "old", "Stop"));
    cleanup.started("root", "current", item);
    cleanup.started("child", "current", item);
    await Effect.runPromise(cleanup.finish("root", "old", "Stop"));
    await Effect.runPromise(cleanup.finish("child", "current", "SubagentStop"));
    await Effect.runPromise(cleanup.finish("child", "current", "SubagentStop"));
    await Effect.runPromise(cleanup.finish("root", "current", "Stop"));
    cleanup.started("root", "next", item);
    await Effect.runPromise(cleanup.close);
    cleanup.started("root", "retired", item);
    await Effect.runPromise(cleanup.close);
    expect(calls).toEqual(
      [
        ["child", "current", "SubagentStop"],
        ["root", "current", "Stop"],
        ["root", "next", "Interrupt"],
      ].map(([threadId, turnId, event]) => ({
        threadId,
        server: "cua_repl",
        tool: "turn_ended",
        arguments: { session_id: threadId, turn_id: turnId, hook_event_name: event },
      })),
    );
  });
});
