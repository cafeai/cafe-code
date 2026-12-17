import { describe, expect, it } from "vitest";
import { resolveOpenCodeSessionConfig } from "./opencodeRuntime.ts";
describe("OpenCode launch-only management configuration", () => {
  it("reports only Cafe servers actually added alongside inherited definitions", () => {
    const updatedAt = "2026-11-10T12:00:00.000Z";
    const launch = resolveOpenCodeSessionConfig(
      undefined,
      [
        {
          id: "shadowed",
          name: "notes",
          updatedAt,
          transport: "stdio",
          command: "node",
          args: ["notes.js"],
          env: {},
          hasSensitiveEnv: false,
        },
        {
          id: "admitted",
          name: "issues",
          updatedAt,
          transport: "http",
          url: "http://127.0.0.1:12345/mcp/remote/issues",
          headers: { Authorization: "Bearer synthetic" },
          hasSensitiveHeaders: true,
        },
      ],
      JSON.stringify({ mcp: { notes: { enabled: false } } }),
    );

    // Even a disabled native override reserves the name. The other server's
    // private transport stays entirely outside the reported inventory.
    expect(JSON.parse(launch.content).mcp).toMatchObject({
      notes: { enabled: false },
      issues: { type: "remote", enabled: true },
    });
    expect(launch.globalMcpSelection).toEqual([{ id: "admitted", updatedAt }]);
  });

  it("keeps inventory/default launches empty and carries only the admitted local bridge", () => {
    expect(resolveOpenCodeSessionConfig().content).toBe("{}");
    const binding = {
      name: "cafe-code-fixture",
      launch: {
        command: "C:\\Cafe App\\Cafe.exe",
        args: ["C:\\Private Files\\bridge.mjs", "C:\\Private Files\\connection.json"],
        env: { ELECTRON_RUN_AS_NODE: "1" },
      },
    };
    const content = resolveOpenCodeSessionConfig(binding).content;
    expect(JSON.parse(content)).toEqual({
      mcp: {
        [binding.name]: {
          type: "local",
          command: [binding.launch.command, ...binding.launch.args],
          environment: { ELECTRON_RUN_AS_NODE: "1" },
          enabled: true,
        },
      },
    });
    expect(content).not.toMatch(/permission|authorization|Bearer/);
  });
});
