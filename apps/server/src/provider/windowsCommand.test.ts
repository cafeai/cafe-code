import { describe, expect, it } from "vitest";
import {
  makeWindowsSafeCommand,
  resolveWindowsExecutablePath,
  resolveWindowsSpawnInvocation,
  WindowsCommandError,
} from "./windowsCommand.ts";

function caseInsensitiveProbe(files: ReadonlyArray<string>) {
  const lowered = new Set(files.map((file) => file.toLowerCase()));
  return (candidate: string) => lowered.has(candidate.toLowerCase());
}

function caseInsensitiveReader(contents: Record<string, string>) {
  const map = new Map(
    Object.entries(contents).map(([file, text]) => [file.toLowerCase(), text] as const),
  );
  return (candidate: string) => map.get(candidate.toLowerCase()) ?? null;
}

const CAFE_CLAUDE_SHIM =
  '@echo off\r\n"%~dp0..\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n';
const NPM_GLOBAL_CLAUDE_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*',
  "",
].join("\r\n");

describe("windowsCommand", () => {
  it.each(["darwin", "linux"] as const)(
    "keeps %s launches shell-free with literal argv",
    (platform) => {
      const resolved = resolveWindowsSpawnInvocation(
        "claude.cmd",
        ["auth", "login", '{"disableAllHooks":true}', "line1\nline2"],
        { platform },
      );
      expect(resolved).toEqual({
        command: "claude.cmd",
        args: ["auth", "login", '{"disableAllHooks":true}', "line1\nline2"],
        shell: false,
      });
    },
  );

  it("launches Windows native .exe executables shell-free even with spaces and multiline args", () => {
    const resolved = resolveWindowsSpawnInvocation(
      "C:\\Program Files\\Claude Code\\claude.exe",
      [
        "--append-system-prompt",
        "Line 1\nLine 2 & %PATH%",
        "--settings",
        '{"disableAllHooks":true}',
      ],
      { platform: "win32" },
    );
    expect(resolved).toEqual({
      command: "C:\\Program Files\\Claude Code\\claude.exe",
      args: [
        "--append-system-prompt",
        "Line 1\nLine 2 & %PATH%",
        "--settings",
        '{"disableAllHooks":true}',
      ],
      shell: false,
    });
  });

  it("escapes existing explicit .cmd batch paths with spaces and JSON args for cmd.exe", () => {
    const batchPath =
      "C:\\Users\\Jane Doe\\AppData\\Local\\CafeCode\\managed\\providers\\claude\\current\\node_modules\\.bin\\claude.cmd";
    const resolved = resolveWindowsSpawnInvocation(
      batchPath,
      ["auth", "login", "--claudeai", '{"disableAllHooks":true}'],
      {
        platform: "win32",
        probeFile: caseInsensitiveProbe([batchPath]),
        readShimFile: caseInsensitiveReader({
          [batchPath]: "@echo off\r\nset CUSTOM_WRAPPER=1\r\nclaude-real.exe %*\r\n",
        }),
      },
    );
    expect(resolved.shell).toBe(true);
    expect(resolved.command).toBe(
      "C:\\Users\\Jane^ Doe\\AppData\\Local\\CafeCode\\managed\\providers\\claude\\current\\node_modules\\.bin\\claude.cmd",
    );
    expect(resolved.args[0]).toBe('^^^"auth^^^"');
    expect(resolved.args[3]).toBe('^^^"{\\^^^"disableAllHooks\\^^^":true}^^^"');
  });

  it("refuses an explicitly missing .cmd wrapper instead of substituting a neighboring executable", () => {
    const missingClaudeBatch = "C:\\Tools\\claude.cmd";
    const neighborClaudeExe =
      "C:\\Tools\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
    expect(() =>
      resolveWindowsSpawnInvocation(missingClaudeBatch, ["--version"], {
        platform: "win32",
        probeFile: caseInsensitiveProbe([neighborClaudeExe]),
        readShimFile: () => null,
      }),
    ).toThrowError(WindowsCommandError);

    try {
      resolveWindowsSpawnInvocation(missingClaudeBatch, ["--version"], {
        platform: "win32",
        probeFile: caseInsensitiveProbe([neighborClaudeExe]),
        readShimFile: () => null,
      });
    } catch (error) {
      expect(error).toBeInstanceOf(WindowsCommandError);
      expect((error as WindowsCommandError).reason).toBe("not-found");
      expect((error as WindowsCommandError).message).toContain("ENOENT");
    }

    const missingNpmBatch = "C:\\Tools\\npm.cmd";
    expect(() =>
      resolveWindowsSpawnInvocation(missingNpmBatch, ["--version"], {
        platform: "win32",
        probeFile: caseInsensitiveProbe([
          "C:\\Tools\\node.exe",
          "C:\\Tools\\node_modules\\npm\\bin\\npm-cli.js",
        ]),
      }),
    ).toThrowError(WindowsCommandError);
  });

  it("unwraps only content-verified Cafe and npm claude.cmd shims to native claude.exe", () => {
    const managedBatch =
      "C:\\Users\\Jane Doe\\AppData\\Local\\CafeCode\\managed\\providers\\claude\\current\\node_modules\\.bin\\claude.cmd";
    const managedExe =
      "C:\\Users\\Jane Doe\\AppData\\Local\\CafeCode\\managed\\providers\\claude\\current\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
    expect(
      resolveWindowsSpawnInvocation(managedBatch, ["--append-system-prompt", "line1\nline2"], {
        platform: "win32",
        probeFile: caseInsensitiveProbe([managedBatch, managedExe]),
        readShimFile: caseInsensitiveReader({ [managedBatch]: CAFE_CLAUDE_SHIM }),
      }),
    ).toEqual({
      command: managedExe,
      args: ["--append-system-prompt", "line1\nline2"],
      shell: false,
    });

    const globalBatch = "C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\claude.cmd";
    const globalExe =
      "C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
    expect(
      resolveWindowsSpawnInvocation("claude", ["--append-system-prompt", "line1\nline2"], {
        cwd: "C:\\work",
        env: {
          PATH: "C:\\Users\\Jane Doe\\AppData\\Roaming\\npm",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        },
        platform: "win32",
        probeFile: caseInsensitiveProbe([globalBatch, globalExe]),
        readShimFile: caseInsensitiveReader({ [globalBatch]: NPM_GLOBAL_CLAUDE_SHIM }),
      }),
    ).toEqual({
      command: globalExe,
      args: ["--append-system-prompt", "line1\nline2"],
      shell: false,
    });

    // A custom claude.cmd that sets environment variables or delegates elsewhere
    // must NOT be bypassed even when a sibling claude.exe exists on disk.
    for (const customShim of [
      '@echo off\r\nset ANTHROPIC_BASE_URL=https://proxy.example\r\n"%~dp0node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n',
      // Early return before forwarding — batch exits without running claude.exe.
      '@echo off\r\nexit /b\r\n"%~dp0node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n',
      // Reordered npm labels / missing dp0 initialization.
      '@ECHO off\r\n:start\r\nGOTO start\r\nSETLOCAL\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n',
      // Duplicated boilerplate line.
      '@echo off\r\n@echo off\r\n"%~dp0node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n',
      // Uninitialized %dp0% in two-line template.
      '@echo off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n',
      // Trailing space on SET dp0=%~dp0 alters the expanded path in batch.
      NPM_GLOBAL_CLAUDE_SHIM.replace("SET dp0=%~dp0", "SET dp0=%~dp0 "),
      // Trailing tab on SET dp0=%~dp0 alters the expanded path in batch.
      NPM_GLOBAL_CLAUDE_SHIM.replace("SET dp0=%~dp0", "SET dp0=%~dp0\t"),
      // Mixing %~dp0 instead of %dp0%\ in the long npm template.
      NPM_GLOBAL_CLAUDE_SHIM.replace("%dp0%\\", "%~dp0"),
    ]) {
      const customResolved = resolveWindowsSpawnInvocation(globalBatch, ["--version"], {
        platform: "win32",
        probeFile: caseInsensitiveProbe([globalBatch, globalExe]),
        readShimFile: caseInsensitiveReader({ [globalBatch]: customShim }),
      });
      expect(customResolved.shell).toBe(true);
      expect(customResolved.command).toBe(
        "C:\\Users\\Jane^ Doe\\AppData\\Roaming\\npm\\claude.cmd",
      );
    }
  });

  it("preserves official npm.cmd launcher semantics through escaped batch execution", () => {
    const probe = caseInsensitiveProbe([
      "C:\\Program Files\\nodejs\\npm.cmd",
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
    ]);
    const command = makeWindowsSafeCommand(
      "npm.cmd",
      ["install", "-g", "@anthropic-ai/claude-code@latest"],
      {
        cwd: "C:\\work",
        env: {
          PATH: "C:\\Program Files\\nodejs",
        },
      },
      "win32",
      probe,
    );
    expect(command.options.shell).toBe(true);
    expect(command.command).toBe("C:\\Program^ Files\\nodejs\\npm.cmd");
    expect(command.args).toEqual([
      '^^^"install^^^"',
      '^^^"-g^^^"',
      '^^^"@anthropic-ai/claude-code@latest^^^"',
    ]);
  });

  it("resolves bare Windows commands from absolute PATH only and ignores cwd, relative PATH, quoted empty PATH, and bare .exe/.com cwd shadowing", () => {
    const probe = caseInsensitiveProbe([
      "C:\\Tools\\claude.exe",
      "C:\\Tools\\claude.com",
      "D:\\work\\claude.exe",
      "D:\\work\\claude.com",
      "D:\\work\\bin\\claude.exe",
    ]);
    for (const pathValue of ["C:\\Tools", "bin;C:\\Tools", '"";C:\\Tools', ".;C:\\Tools"]) {
      const env = {
        PATH: pathValue,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      };
      for (const cwd of ["C:\\Cafe", "C:\\Temp\\login", "C:\\Home", "D:\\work"]) {
        expect(
          resolveWindowsSpawnInvocation("claude", ["--version"], {
            cwd,
            env,
            platform: "win32",
            probeFile: probe,
          }),
        ).toEqual({
          command: "C:\\Tools\\claude.COM",
          args: ["--version"],
          shell: false,
        });
        expect(
          resolveWindowsSpawnInvocation("claude.exe", ["--version"], {
            cwd,
            env,
            platform: "win32",
            probeFile: probe,
          }),
        ).toEqual({
          command: "C:\\Tools\\claude.exe",
          args: ["--version"],
          shell: false,
        });
        expect(
          resolveWindowsExecutablePath("claude.com", {
            cwd,
            env,
            probeFile: probe,
          }),
        ).toBe("C:\\Tools\\claude.com");
      }
    }

    // Valid forward-slash UNC PATH entries must resolve identically to backslash UNC.
    const uncProbe = caseInsensitiveProbe([
      "\\\\host\\share\\bin\\claude.exe",
      "C:\\Tools\\claude.exe",
    ]);
    expect(
      resolveWindowsExecutablePath("claude", {
        cwd: "D:\\work",
        env: { PATH: "//host/share/bin;C:\\Tools", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        probeFile: uncProbe,
      }),
    ).toBe("\\\\host\\share\\bin\\claude.EXE");
  });

  it("counts only supported Windows extensions against the 4,096 candidate probe cap", () => {
    const probe = caseInsensitiveProbe(["C:\\fixture0\\claude.exe"]);
    const resolved = resolveWindowsSpawnInvocation("claude", ["--version"], {
      cwd: "C:\\work",
      env: {
        PATH: Array.from({ length: 320 }, (_, index) => `C:\\fixture${index}`).join(";"),
        PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC;.PS1",
      },
      platform: "win32",
      probeFile: probe,
    });
    expect(resolved).toEqual({
      command: "C:\\fixture0\\claude.EXE",
      args: ["--version"],
      shell: false,
    });

    // 1,025 directories * 4 supported extensions = 4,100 > 4,096 is refused.
    expect(() =>
      resolveWindowsSpawnInvocation("claude", ["--version"], {
        cwd: "C:\\work",
        env: {
          PATH: Array.from({ length: 1025 }, (_, index) => `C:\\fixture${index}`).join(";"),
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        },
        platform: "win32",
        probeFile: () => false,
      }),
    ).toThrowError(WindowsCommandError);
  });

  it("rejects drive-relative and NUL-contaminated native .exe invocations", () => {
    for (const [command, args] of [
      ["C:claude.exe", []],
      ["C:\\tools\\bad\u0000\\claude.exe", []],
      ["C:\\tools\\claude.exe", ["ok", "bad\u0000arg"]],
    ] as const) {
      expect(() => resolveWindowsSpawnInvocation(command, args, { platform: "win32" })).toThrow(
        WindowsCommandError,
      );
    }
  });

  it("skips npm extensionless and PowerShell shims to select claude.cmd", () => {
    const probe = caseInsensitiveProbe([
      "C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\claude",
      "C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\claude.ps1",
      "C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\claude.cmd",
    ]);
    const resolved = resolveWindowsSpawnInvocation("claude", ["--version"], {
      cwd: "C:\\work",
      env: {
        PATH: "C:\\Users\\Jane Doe\\AppData\\Roaming\\npm",
        PATHEXT: ".COM;.EXE;.PS1;.BAT;.CMD",
      },
      platform: "win32",
      probeFile: probe,
      readShimFile: () => null,
    });
    expect(resolved.shell).toBe(true);
    expect(resolved.command).toBe("C:\\Users\\Jane^ Doe\\AppData\\Roaming\\npm\\claude.CMD");
  });

  it("resolves extensionless claude to native claude.exe shell-free and preserves multiline args", () => {
    const probe = caseInsensitiveProbe([
      "C:\\Users\\Alice\\.local\\bin\\claude",
      "C:\\Users\\Alice\\.local\\bin\\claude.exe",
    ]);
    const resolved = resolveWindowsSpawnInvocation(
      "claude",
      ["--append-system-prompt", "first\nsecond"],
      {
        cwd: "C:\\work",
        env: {
          PATH: "C:\\Users\\Alice\\.local\\bin",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        },
        platform: "win32",
        probeFile: probe,
      },
    );
    expect(resolved).toEqual({
      command: "C:\\Users\\Alice\\.local\\bin\\claude.EXE",
      args: ["--append-system-prompt", "first\nsecond"],
      shell: false,
    });
  });

  it("throws a typed not-found ENOENT error when a Windows command is missing from PATH", () => {
    expect(() =>
      resolveWindowsSpawnInvocation("claude", ["--version"], {
        cwd: "C:\\work",
        env: { PATH: "C:\\empty" },
        platform: "win32",
        probeFile: () => false,
      }),
    ).toThrowError(WindowsCommandError);

    try {
      resolveWindowsSpawnInvocation("claude", ["--version"], {
        cwd: "C:\\work",
        env: { PATH: "C:\\empty" },
        platform: "win32",
        probeFile: () => false,
      });
    } catch (error) {
      expect(error).toBeInstanceOf(WindowsCommandError);
      expect((error as WindowsCommandError).reason).toBe("not-found");
      expect((error as WindowsCommandError).message).toContain("ENOENT");
    }
  });

  it.each(["\u0000", "\r", "\n"])(
    "rejects control character %j in Windows batch arguments",
    (character) => {
      const batchPath = "C:\\tools\\claude.cmd";
      expect(() =>
        resolveWindowsSpawnInvocation(batchPath, [`arg${character}inject`], {
          platform: "win32",
          probeFile: caseInsensitiveProbe([batchPath]),
          readShimFile: () => null,
        }),
      ).toThrowError(WindowsCommandError);
    },
  );

  it.each([
    "",
    "C:claude",
    "C:",
    "C:\\tools\\claude.ps1",
    "\\Tools\\claude.exe",
    "/Tools/claude.exe",
  ])("rejects unsupported Windows command spelling %j", (command) => {
    expect(() =>
      resolveWindowsSpawnInvocation(command, ["--version"], {
        platform: "win32",
        probeFile: () => true,
      }),
    ).toThrowError(WindowsCommandError);
  });
});
