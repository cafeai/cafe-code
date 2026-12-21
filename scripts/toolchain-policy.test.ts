// @effect-diagnostics-next-line nodeBuiltinImport:off
import { readFileSync } from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function readJson(relativePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(resolve(repoRoot, relativePath), "utf8")) as Record<
    string,
    unknown
  >;
}

function readStringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => {
      return typeof entry[1] === "string";
    }),
  );
}

describe("repository toolchain policy", () => {
  it("keeps the server, scripts, and staged Claude SDK on one exact version", () => {
    const sdkName = "@anthropic-ai/claude-agent-sdk";
    const packagePaths = [
      "apps/server/package.json",
      "scripts/package.json",
      "packaging/desktop-runtime/package.json",
    ];
    const pins = packagePaths.map(
      (packagePath) => readStringMap(readJson(packagePath).dependencies)[sdkName],
    );

    for (const [index, pin] of pins.entries()) {
      expect(pin, packagePaths[index]).toMatch(/^\d+\.\d+\.\d+$/);
      expect(pin, packagePaths[index]).toBe(pins[0]);
    }
  });

  it("keeps the staged desktop dependency graph in a checked-in workspace", () => {
    const rootPackage = readJson("package.json");
    const desktopPackage = readJson("apps/desktop/package.json");
    const serverPackage = readJson("apps/server/package.json");
    const stagePackage = readJson("packaging/desktop-runtime/package.json");
    const desktopDependencies = readStringMap(desktopPackage.dependencies);
    const serverDependencies = readStringMap(serverPackage.dependencies);
    const compiledOrDevelopmentOnly = new Set(["@pierre/diffs", "@anthropic-ai/sdk"]);
    const expectedDependencies = Object.fromEntries(
      Object.entries({ ...serverDependencies, ...desktopDependencies }).filter(
        ([name, spec]) =>
          name !== "electron" &&
          !spec.startsWith("workspace:") &&
          !compiledOrDevelopmentOnly.has(name),
      ),
    );

    expect(stagePackage.name).toBe("@cafecode/desktop-runtime");
    expect(stagePackage.private).toBe(true);
    expect(readStringMap(rootPackage.scripts)).not.toHaveProperty("postinstall");
    expect(readStringMap(stagePackage.scripts).postinstall).toBe(
      "node ../../scripts/ensure-desktop-runtime.ts",
    );
    expect(stagePackage.dependencies).toEqual(expectedDependencies);
    expect(stagePackage.devDependencies).toEqual({
      "@anthropic-ai/sdk": serverDependencies["@anthropic-ai/sdk"],
      electron: desktopDependencies.electron,
      "electron-builder": readStringMap(rootPackage.devDependencies)["electron-builder"],
    });
  });
});
