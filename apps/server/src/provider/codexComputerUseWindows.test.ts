import { createHash } from "node:crypto";
// Real temporary files exercise descriptor, hard-link and symlink checks.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
// The Store fixture uses Windows paths. File checks use native temporary paths.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join, win32 } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  checkComputerUseBinaryDirectory,
  inspectWindowsComputerUse,
  verifyComputerUseExecutable,
} from "./codexComputerUseWindows.ts";

const probe = vi.hoisted(() =>
  vi.fn(
    (
      _file: string,
      _args: readonly string[],
      _options: unknown,
      done: (error: Error | null, output: string) => void,
    ) => done(null, "null"),
  ),
);
vi.mock("node:child_process", () => ({ execFile: probe }));

// Public SHA-256 values from the x64 26.1218.6710.0 MSIX block map. Capture
// both independently calculated cache names to catch path/case/order drift.
const roles = {
  "cua_node/manifest.json": "fcTBI+IUxc3Z5Y19ghfb1WN64fLkUG9jTHif9zr1Xso=",
  "cua_node/bin/node.exe": "J7gCXbSZPuyi4XM9aiaerBSvxi+BUzZvRb8OKO3RxNo=",
  "cua_node/bin/node_repl.exe": "gvZ3SZeVtp9sLgD2QhIpkBv7uXLvKqRqBfinv9ryT4w=",
  "codex.exe": "NUKY4GxCcrblQTv9BVS8jzXnhivA2r5DKQmUiWR1G+s=",
  "codex-code-mode-host.exe": "NXbuDTv10Dk5XAk8+8UO3Ad9sc826mzvVb/3xhoiqtU=",
  "codex-windows-sandbox-setup.exe": "QnTWJvNkX4OYJkKH5lEOykWBF5G2pKHT6wf3gA5UwRw=",
  "codex-command-runner.exe": "E7FVgLAZE+9rkh/dL/znxf247fXmTvkyORW67ebU2/Q=",
  "cua_node/bin/node_modules/@oai/sky/bin/windows/codex-computer-use.exe":
    "GfnxccuojRHFJNSFLi911vqCMwic8+SIO+E26EF8sFc=",
};

function fixture(arch = "x64") {
  const pkg = {
    family: "OpenAI.Codex_2p2nqsd0c76g0",
    publisher: "CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B",
    signature: "Store",
    status: "Ok",
    development: false,
    partial: false,
    direct: false,
    local: String.raw`C:\Users\Test User\AppData\Local`,
    root: String.raw`C:\Program Files\WindowsApps\OpenAI.Codex_26.1218.6710.0_${arch}__2p2nqsd0c76g0`,
    arch,
    version: "26.1218.6710.0",
  };
  const entries = Object.entries(roles)
    .map(([file, hash]) => {
      const name = win32.join("app/resources", file);
      return file.endsWith(".json")
        ? `<File Name="${name}" Size="431"><Block Hash="${hash}"/></File>`
        : `<File Name="${name}" Size="80000"><Block Hash="IGNORE"/><b4:FileHash Hash="${hash}"/></File>`;
    })
    .join("");
  const xml = `<BlockMap HashMethod="http://www.w3.org/2001/04/xmlenc#sha256">${entries}</BlockMap>`;
  const host = {
    queryPackage: vi.fn(async () => JSON.stringify(pkg)),
    checkFile: vi.fn(async (_file: string) => {}),
    checkDirectory: vi.fn(async (_directory: string) => {}),
    blockMap: vi.fn(async (_file: string) => xml),
    verify: vi.fn(async (_file: string, _digest: string, _signal?: AbortSignal) => {}),
  };
  return { host, pkg, xml };
}

describe("Windows Computer Use installation", () => {
  it("coalesces only simultaneous probes and runs a bounded current-user query outside the project", async () => {
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    try {
      const result = await Promise.all([inspectWindowsComputerUse(), inspectWindowsComputerUse()]);
      expect(result).toEqual([{ status: "missing-app" }, { status: "missing-app" }]);
      const system = String.raw`C:\Windows\System32`;
      const shell = win32.join(system, "WindowsPowerShell/v1.0");
      expect(probe).toHaveBeenCalledExactlyOnceWith(
        win32.join(shell, "powershell.exe"),
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          expect.stringContaining("Get-AppxPackage -Name OpenAI.Codex -PackageTypeFilter Main"),
        ],
        {
          cwd: system,
          shell: false,
          windowsHide: true,
          timeout: 5000,
          maxBuffer: 16 * 1024,
          env: {
            SystemRoot: String.raw`C:\Windows`,
            WINDIR: String.raw`C:\Windows`,
            PATH: system,
            PSModulePath: win32.join(shell, "Modules"),
          },
        },
        expect.any(Function),
      );
      probe.mockImplementationOnce((_file, _args, _options, done) =>
        done(new Error("private"), ""),
      );
      expect(await inspectWindowsComputerUse()).toEqual({ status: "incompatible" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("binds staged executables to the Store package and loads JS only from WindowsApps", async () => {
    const { host, pkg } = fixture();
    const resources = win32.join(pkg.root, "app/resources");
    const modules = win32.join(resources, "cua_node/bin/node_modules");
    const runtime = win32.join(pkg.local, "OpenAI/Codex/runtimes/cua_node/253adae2dee2d150/bin");
    const helper = win32.join(runtime, "node_modules/@oai/sky/bin/windows/codex-computer-use.exe");
    const paths = {
      node: win32.join(runtime, "node.exe"),
      repl: win32.join(runtime, "node_repl.exe"),
      cli: win32.join(pkg.local, "OpenAI/Codex/bin/d4f3af0af09861c7/codex.exe"),
      launcher: win32.join(modules, "@oai/cua-repl/bin/cua-repl.mjs"),
      modules,
    };
    expect(await inspectWindowsComputerUse(host)).toEqual({
      status: "installed",
      platform: "win32",
      resources,
      paths,
      helper,
    });
    expect(host.blockMap).toHaveBeenCalledWith(win32.join(pkg.root, "AppxBlockMap.xml"));
    expect(host.checkFile.mock.calls.every(([path]) => path.startsWith(modules))).toBe(true);
    expect(host.checkFile).toHaveBeenCalledWith(paths.launcher);
    expect(host.verify.mock.calls.map(([path]) => path)).toEqual([
      helper,
      paths.node,
      paths.repl,
      paths.cli,
      ...[
        "codex-code-mode-host.exe",
        "codex-windows-sandbox-setup.exe",
        "codex-command-runner.exe",
      ].map((file) => win32.join(win32.dirname(paths.cli), file)),
    ]);
    expect(host.verify).toHaveBeenCalledWith(
      paths.node,
      Buffer.from(roles["cua_node/bin/node.exe"], "base64").toString("hex"),
      expect.any(AbortSignal),
    );
  });

  it("uses the registered core directly only when the host can open each executable", async () => {
    const { host, pkg } = fixture("arm64");
    pkg.direct = true;
    pkg.local = "";
    const resources = win32.join(pkg.root, "app/resources");
    const bin = win32.join(resources, "cua_node/bin");
    const helper = win32.join(
      bin,
      "node_modules/@oai/sky/bin/windows/codex-computer-use-arm64.exe",
    );
    expect(await inspectWindowsComputerUse(host)).toMatchObject({
      status: "installed",
      helper,
      paths: {
        node: win32.join(bin, "node.exe"),
        repl: win32.join(bin, "node_repl.exe"),
        cli: win32.join(resources, "codex.exe"),
      },
    });
    expect(host.checkFile).toHaveBeenCalledWith(helper);
    expect(host.verify).not.toHaveBeenCalled();
    expect(host.blockMap).not.toHaveBeenCalled();
    host.checkFile.mockImplementation(async (file) => {
      if (file === helper) throw new Error("changed");
    });
    expect(await inspectWindowsComputerUse(host)).toEqual({ status: "incompatible" });
  });

  it("requires the architecture-specific helper instead of falling back to x64", async () => {
    const { host, xml } = fixture("arm64");
    expect(await inspectWindowsComputerUse(host)).toEqual({ status: "incompatible" });
    expect(host.verify).not.toHaveBeenCalled();
    host.blockMap.mockResolvedValue(
      xml.replace("codex-computer-use.exe", "codex-computer-use-arm64.exe"),
    );
    expect(await inspectWindowsComputerUse(host)).toMatchObject({
      status: "installed",
      helper: expect.stringMatching(/codex-computer-use-arm64\.exe$/u),
    });
  });

  it.each([
    { family: "OpenAI.Codex_other" },
    { publisher: "CN=Other" },
    { signature: "Developer" },
    { status: "Modified" },
    { partial: true },
    { development: true },
    { arch: "x86" },
    { version: "26.1218.6711.0" },
    { root: String.raw`D:\work\OpenAI.Codex_26.1218.6710.0_x64__2p2nqsd0c76g0` },
    { local: String.raw`\\server\share` },
  ])("rejects untrusted package properties %j before filesystem access", async (changes) => {
    const { host, pkg } = fixture();
    host.queryPackage.mockResolvedValue(JSON.stringify({ ...pkg, ...changes }));
    expect(await inspectWindowsComputerUse(host)).toEqual({ status: "incompatible" });
    expect(host.checkFile).not.toHaveBeenCalled();
    expect(host.verify).not.toHaveBeenCalled();
  });

  it("distinguishes missing setup from ambiguous, inaccessible and tampered installations", async () => {
    const { host } = fixture();
    host.queryPackage.mockResolvedValueOnce("null").mockRejectedValueOnce(new Error("unavailable"));
    expect(await inspectWindowsComputerUse(host)).toEqual({ status: "missing-app" });
    expect(await inspectWindowsComputerUse(host)).toEqual({ status: "incompatible" });
    host.verify.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "ENOENT" }));
    expect(await inspectWindowsComputerUse(host)).toEqual({ status: "missing-helper" });
    host.verify.mockRejectedValueOnce(new Error("digest mismatch"));
    expect(await inspectWindowsComputerUse(host)).toEqual({ status: "incompatible" });
    host.checkFile.mockRejectedValueOnce(new Error("missing transport"));
    expect(await inspectWindowsComputerUse(host)).toEqual({ status: "incompatible" });
  });

  it("requires whole-file hashes in a valid SHA-256 block map", async () => {
    const { host, xml } = fixture();
    for (const input of [
      xml.replace("sha256", "sha1"),
      xml.replace("b4:FileHash", "Block"),
      xml.slice(1),
      "<!DOCTYPE BlockMap>" + xml,
    ]) {
      host.blockMap.mockResolvedValue(input);
      expect(await inspectWindowsComputerUse(host)).toEqual({ status: "incompatible" });
    }
    expect(host.verify).not.toHaveBeenCalled();
  });

  it("rejects DLLs and application redirection next to staged binaries", async () => {
    const folder = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "cua test-")));
    try {
      await fs.writeFile(join(folder, "node.exe"), "fixture");
      await checkComputerUseBinaryDirectory(folder);
      for (const name of ["alternate.DLL", "node.exe.local", "node.exe.manifest"]) {
        const path = join(folder, name);
        await fs.writeFile(path, "fixture");
        await expect(checkComputerUseBinaryDirectory(folder)).rejects.toThrow();
        await fs.unlink(path);
      }
    } finally {
      await fs.rm(folder, { recursive: true, force: true });
    }
  });

  it("rechecks changed bytes and rejects linked binaries even when contents match", async () => {
    const folder = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "cua test-")));
    try {
      const file = join(folder, "node.exe");
      const content = Buffer.alloc(512 * 1024, 7);
      const expected = createHash("sha256").update(content).digest("hex");
      await fs.writeFile(file, content);
      await verifyComputerUseExecutable(file, expected);
      await expect(
        verifyComputerUseExecutable(file, expected, AbortSignal.abort()),
      ).rejects.toThrow();
      content[content.length - 1] = 9;
      await fs.writeFile(file, content);
      await expect(verifyComputerUseExecutable(file, expected)).rejects.toThrow();
      const modified = createHash("sha256").update(content).digest("hex");
      const link = join(folder, "other");
      await fs.link(file, link);
      await expect(verifyComputerUseExecutable(file, modified)).rejects.toThrow();
      await fs.unlink(link);
      try {
        await fs.symlink(file, link);
      } catch (error) {
        if (
          process.platform === "win32" &&
          error instanceof Error &&
          "code" in error &&
          error.code === "EPERM"
        )
          return;
        throw error;
      }
      await expect(verifyComputerUseExecutable(link, modified)).rejects.toThrow();
    } finally {
      await fs.rm(folder, { recursive: true, force: true });
    }
  });
});
