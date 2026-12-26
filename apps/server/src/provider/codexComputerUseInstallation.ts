// Native macOS signing uses a fixed executable and a joined, bounded child.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { execFile } from "node:child_process";
// Validate the exact native entry (including symlinks and file mode).
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
// These are native bundle paths, never user-provided launch commands.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import type { CodexComputerUseInstallation } from "@cafecode/contracts";
import { ServerSettings } from "@cafecode/contracts";
import { fromLenientJson } from "@cafecode/shared/schemaJson";
import * as Schema from "effect/Schema";
import { readMcpFile } from "../mcp/privateFiles.ts";
import {
  inspectWindowsComputerUse,
  type WindowsComputerUseInstallation,
} from "./codexComputerUseWindows.ts";

type Installation =
  | WindowsComputerUseInstallation
  | { readonly status: Exclude<CodexComputerUseInstallation, "installed"> }
  | { readonly status: "installed"; readonly resources: string; readonly helper: string };

async function signatureMatches(file: string, identifier: string): Promise<boolean> {
  // The outer signature covers JS, instructions and package manifests too.
  // Verify each executable separately to bind its role and signing team.
  const requirement = `anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2" and identifier "${identifier}"`;
  return new Promise((resolve) => {
    execFile(
      "/usr/bin/codesign",
      ["--verify", "--strict", `-R=${requirement}`, file],
      { env: {}, timeout: 5000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 },
      (error) => resolve(error === null),
    );
  });
}

async function checkEntry(file: string, kind: "directory" | "file" | "executable") {
  const info = await lstat(file);
  if (
    (kind === "directory" ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) ||
    (kind === "executable" && (info.mode & 0o111) === 0) ||
    (info.uid !== 0 && info.uid !== process.getuid?.()) ||
    (info.mode & 0o022) !== 0 ||
    (await realpath(file)) !== file
  ) {
    throw new Error("Unsafe Computer Use component.");
  }
}

async function present(file: string) {
  try {
    await checkEntry(file, "directory");
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

// @oai/cua-repl's packaged README specifies cua_node, its own NodeREPL,
// @oai/cua/tinyskyAlt and @oai/sky/service. Never resolve these from PATH,
// the project, the account's shadow home or a separately installed package.
export function computerUsePaths(resources: string) {
  const bin = join(resources, "cua_node/bin");
  const modules = join(resources, "cua_node/lib/node_modules");
  return {
    modules,
    launcher: join(modules, "@oai/cua-repl/bin/cua-repl.mjs"),
    node: join(bin, "node"),
    repl: join(bin, "node_repl"),
    cli: join(resources, "codex-cli/CodexCLI.app/Contents/MacOS/codex"),
  };
}

export async function inspectCodexComputerUse(
  host = {
    platform: process.platform,
    home: homedir(),
    systemApps: "/Applications",
    verify: signatureMatches,
  },
): Promise<Installation | undefined> {
  if (host.platform === "win32") return inspectWindowsComputerUse();
  if (host.platform !== "darwin") return undefined;
  try {
    const helper = join(host.home, ".codex/computer-use/Codex Computer Use.app");
    const applications = [host.systemApps, join(host.home, "Applications")];
    let found = false;
    for (const directory of applications) {
      for (const name of ["ChatGPT.app", "Codex.app"]) {
        const app = join(directory, name);
        if (!(await present(app))) continue;
        found = true;
        const resources = join(app, "Contents/Resources");
        const paths = computerUsePaths(resources);
        try {
          await checkEntry(paths.launcher, "file");
          for (const pkg of ["sky", "cua", "cua-repl"]) {
            await checkEntry(join(paths.modules, "@oai", pkg, "package.json"), "file");
          }
          for (const file of [paths.node, paths.repl, paths.cli]) {
            await checkEntry(file, "executable");
          }
        } catch {
          continue;
        }
        if (!(await host.verify(app, "com.openai.codex"))) continue;
        if (!(await present(helper))) return { status: "missing-helper" };
        if (
          (await host.verify(helper, "com.openai.sky.CUAService")) &&
          (await host.verify(paths.node, "node")) &&
          (await host.verify(paths.repl, "node_repl")) &&
          (await host.verify(paths.cli, "codex"))
        ) {
          return { status: "installed", resources, helper };
        }
      }
    }
    return { status: found ? "incompatible" : "missing-app" };
  } catch {
    return { status: "incompatible" };
  }
}

const decodeSettings = Schema.decodeUnknownExit(fromLenientJson(ServerSettings));

// A detached provider daemon can outlive the settings writer. Read this
// profile's atomically published choice at each opening, without waiting for
// a watcher or borrowing an authentication home. Any read failure means off.
export async function computerUseOptedIn(settingsPath: string): Promise<boolean> {
  try {
    const raw = await readMcpFile(settingsPath);
    if (!raw) return false;
    const settings = decodeSettings(raw);
    return settings._tag === "Success" && settings.value.codexComputerUseEnabled;
  } catch {
    return false;
  }
}
