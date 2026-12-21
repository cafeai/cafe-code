import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { assertSuccess } from "@effect/vitest/utils";
import * as Effect from "effect/Effect";
import * as Encoding from "effect/Encoding";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { nextUUIDv4 } from "@cafecode/shared/nodeUuid";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import {
  type CommandAvailabilityProbe,
  isCommandAvailable,
  launchBrowser,
  launchEditorProcess,
  launchTerminalProcess,
  resolveAvailableEditors,
  resolveBrowserLaunch,
  resolveEditorLaunch,
  resolveEditorProcessLaunch,
  resolveTerminalAvailability,
  resolveTerminalLaunch,
  resolveTerminalProcessLaunch,
} from "./externalLauncher.ts";

function commandsAvailable(...commands: ReadonlyArray<string>): CommandAvailabilityProbe {
  const available = new Set(commands);
  return (command) => available.has(command);
}

function encodeUtf16LeBase64(input: string): string {
  const bytes = new Uint8Array(input.length * 2);
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    bytes[index * 2] = code & 0xff;
    bytes[index * 2 + 1] = code >>> 8;
  }
  return Encoding.encodeBase64(bytes);
}

function makeMockDetachedHandle(onUnref: () => void = () => undefined) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    unref: Effect.sync(() => {
      onUnref();
      return Effect.void;
    }),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeWindowsEditorInstallation(version?: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temporaryRoot = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-editor-launch-" });
    const installation = path.join(
      yield* fs.realPath(temporaryRoot),
      "Editor & %literal%! (fixture)",
    );
    const bin = path.join(installation, "bin");
    const executable = path.join(installation, "Code.exe");
    const cli = path.join(
      installation,
      ...(version ? [version] : []),
      "resources",
      "app",
      "out",
      "cli.js",
    );
    const shim = path.join(bin, "code.cmd");
    yield* fs.makeDirectory(bin, { recursive: true });
    yield* fs.makeDirectory(path.dirname(cli), { recursive: true });
    yield* fs.writeFileString(executable, "synthetic native executable metadata");
    yield* fs.writeFileString(cli, "synthetic editor CLI metadata");
    yield* fs.writeFileString(
      shim,
      [
        "@echo off",
        "setlocal",
        "set VSCODE_DEV=",
        "set ELECTRON_RUN_AS_NODE=1",
        `"%~dp0..\\Code.exe" "%~dp0..\\${version ? `${version}\\` : ""}resources\\app\\out\\cli.js" %*`,
        "IF %ERRORLEVEL% NEQ 0 EXIT /b %ERRORLEVEL%",
        "endlocal",
        "",
      ].join("\r\n"),
    );
    return { bin, executable, cli, shim, env: { PATH: bin, PATHEXT: ".EXE;.CMD" } };
  });
}

it.layer(NodeServices.layer)("resolveEditorLaunch", (it) => {
  it.effect(
    "launches admitted Windows editor shims as native executable plus structured CLI args",
    () =>
      Effect.gen(function* () {
        const files = yield* makeWindowsEditorInstallation(
          "3105ef6d4409c52eeb18800eea5b5d40ac2c539a",
        );
        const target = String.raw`C:\workspace\review & %literal%! (final).md:42:7`;
        const launch = yield* resolveEditorLaunch(
          { cwd: target, editor: "vscode" },
          "win32",
          files.env,
        );
        assert.deepEqual(launch, {
          command: files.executable,
          args: [files.cli, "--goto", target],
          windowsNodeMode: true,
        });
        assert.deepEqual(resolveAvailableEditors("win32", files.env), ["vscode"]);

        const environment = { ...files.env, VSCODE_DEV: "1", Electron_Run_As_Node: "0" };
        const processLaunch = resolveEditorProcessLaunch(launch, "win32", environment);
        assert.equal(processLaunch.command, files.executable);
        assert.deepEqual(processLaunch.args, [files.cli, "--goto", target]);
        assert.deepEqual(processLaunch.options, {
          detached: true,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          shell: false,
          env: { ...files.env, ELECTRON_RUN_AS_NODE: "1" },
          extendEnv: false,
        });
        assert.equal(environment.VSCODE_DEV, "1");
      }),
  );

  it.effect(
    "omits unsupported Windows shims and rejects explicit selection with a fixed diagnostic",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const files = yield* makeWindowsEditorInstallation();
        yield* fs.writeFileString(files.shim, "@echo off\r\nPRIVATE FIXTURE CONTENT %*\r\n");
        assert.deepEqual(resolveAvailableEditors("win32", files.env), []);
        const result = yield* resolveEditorLaunch(
          { cwd: String.raw`C:\workspace\file.md`, editor: "vscode" },
          "win32",
          files.env,
        ).pipe(Effect.result);
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.equal(
            result.failure.message,
            "Installed editor command cannot be launched safely on Windows.",
          );
          assert.notInclude(result.failure.message, "PRIVATE FIXTURE CONTENT");
          assert.notInclude(result.failure.message, files.shim);
        }
      }),
  );

  it.effect(
    "keeps native Windows editor executables on direct argv and inherited environment",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const files = yield* makeWindowsEditorInstallation();
        const nativeCommand = path.join(files.bin, "code.EXE");
        yield* fs.writeFileString(nativeCommand, "synthetic native executable metadata");
        const target = String.raw`C:\workspace\file.md:42`;
        const launch = yield* resolveEditorLaunch(
          { cwd: target, editor: "vscode" },
          "win32",
          files.env,
        );
        assert.deepEqual(launch, { command: nativeCommand, args: ["--goto", target] });
        assert.deepEqual(resolveEditorProcessLaunch(launch, "win32", files.env).options, {
          detached: true,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          shell: false,
        });
      }),
  );

  it.effect("does not replace an unsupported Windows editor command with another alias", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const files = yield* makeWindowsEditorInstallation();
      yield* fs.writeFileString(path.join(files.bin, "zed.cmd"), "@echo off\r\nunknown %*\r\n");
      yield* fs.writeFileString(path.join(files.bin, "zeditor.EXE"), "synthetic native alias");
      assert.notInclude(resolveAvailableEditors("win32", files.env), "zed");
      const result = yield* resolveEditorLaunch(
        { cwd: String.raw`C:\workspace\file.md`, editor: "zed" },
        "win32",
        files.env,
      ).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.equal(
          result.failure.message,
          "Installed editor command cannot be launched safely on Windows.",
        );
      }
    }),
  );

  it.effect("returns commands for representative editors across launch styles", () =>
    Effect.gen(function* () {
      const vscodeLaunch = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "vscode" },
        "darwin",
        { PATH: "" },
      );
      assert.deepEqual(vscodeLaunch, {
        command: "code",
        args: ["/tmp/workspace"],
      });

      const kiroLaunch = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "kiro" },
        "darwin",
        { PATH: "" },
      );
      assert.deepEqual(kiroLaunch, {
        command: "kiro",
        args: ["ide", "/tmp/workspace"],
      });

      const zedLaunch = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "zed" },
        "darwin",
        { PATH: "" },
      );
      assert.deepEqual(zedLaunch, {
        command: "zed",
        args: ["/tmp/workspace"],
      });

      const ideaLaunch = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "idea" },
        "darwin",
      );
      assert.deepEqual(ideaLaunch, {
        command: "idea",
        args: ["/tmp/workspace"],
      });
    }),
  );

  it.effect("applies launch-style-specific navigation arguments", () =>
    Effect.gen(function* () {
      const vscodeLineAndColumn = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace/src/process/externalLauncher.ts:71:5", editor: "vscode" },
        "darwin",
        { PATH: "" },
      );
      assert.deepEqual(vscodeLineAndColumn, {
        command: "code",
        args: ["--goto", "/tmp/workspace/src/process/externalLauncher.ts:71:5"],
      });

      const kiroLineAndColumn = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace/src/process/externalLauncher.ts:71:5", editor: "kiro" },
        "darwin",
        { PATH: "" },
      );
      assert.deepEqual(kiroLineAndColumn, {
        command: "kiro",
        args: ["ide", "--goto", "/tmp/workspace/src/process/externalLauncher.ts:71:5"],
      });

      const zedLineAndColumn = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace/src/process/externalLauncher.ts:71:5", editor: "zed" },
        "darwin",
        { PATH: "" },
      );
      assert.deepEqual(zedLineAndColumn, {
        command: "zed",
        args: ["/tmp/workspace/src/process/externalLauncher.ts:71:5"],
      });

      const zedLineOnly = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace/AGENTS.md:48", editor: "zed" },
        "darwin",
        { PATH: "" },
      );
      assert.deepEqual(zedLineOnly, {
        command: "zed",
        args: ["/tmp/workspace/AGENTS.md:48"],
      });

      const ideaLineOnly = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace/AGENTS.md:48", editor: "idea" },
        "darwin",
      );
      assert.deepEqual(ideaLineOnly, {
        command: "idea",
        args: ["--line", "48", "/tmp/workspace/AGENTS.md"],
      });

      const ideaLineAndColumn = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace/src/process/externalLauncher.ts:71:5", editor: "idea" },
        "darwin",
      );
      assert.deepEqual(ideaLineAndColumn, {
        command: "idea",
        args: ["--line", "71", "--column", "5", "/tmp/workspace/src/process/externalLauncher.ts"],
      });
    }),
  );

  it.effect("falls back to zeditor when zed is not installed", () =>
    Effect.gen(function* () {
      const result = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "zed" },
        "linux",
        { PATH: "" },
        commandsAvailable("zeditor"),
      );

      assert.deepEqual(result, {
        command: "zeditor",
        args: ["/tmp/workspace"],
      });
    }),
  );

  it.effect("falls back to the primary command when no alias is installed", () =>
    Effect.gen(function* () {
      const result = yield* resolveEditorLaunch({ cwd: "/tmp/workspace", editor: "zed" }, "linux", {
        PATH: "",
      });
      assert.deepEqual(result, {
        command: "zed",
        args: ["/tmp/workspace"],
      });
    }),
  );

  it.effect("maps file-manager editor to OS open commands", () =>
    Effect.gen(function* () {
      const launch1 = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "file-manager" },
        "darwin",
        { PATH: "" },
      );
      assert.deepEqual(launch1, {
        command: "open",
        args: ["/tmp/workspace"],
      });

      const launch2 = yield* resolveEditorLaunch(
        { cwd: "C:\\workspace", editor: "file-manager" },
        "win32",
        { PATH: "" },
      );
      assert.deepEqual(launch2, {
        command: "explorer",
        args: ["C:\\workspace"],
      });

      const launch3 = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "file-manager" },
        "linux",
        { PATH: "" },
      );
      assert.deepEqual(launch3, {
        command: "xdg-open",
        args: ["/tmp/workspace"],
      });
    }),
  );

  it.effect("prefers Dolphin for the file-manager editor in KDE sessions", () =>
    Effect.gen(function* () {
      const launch = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "file-manager" },
        "linux",
        { PATH: "", XDG_CURRENT_DESKTOP: "KDE" },
        commandsAvailable("dolphin", "gio", "xdg-open"),
      );

      assert.deepEqual(launch, {
        command: "dolphin",
        args: ["/tmp/workspace"],
      });
    }),
  );

  it.effect("uses gio open for the Linux file-manager editor when available outside KDE", () =>
    Effect.gen(function* () {
      const launch = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "file-manager" },
        "linux",
        { PATH: "", XDG_CURRENT_DESKTOP: "GNOME" },
        commandsAvailable("gio", "xdg-open"),
      );

      assert.deepEqual(launch, {
        command: "gio",
        args: ["open", "/tmp/workspace"],
      });
    }),
  );

  it.effect(
    "falls back to xdg-open for the Linux file-manager editor when gio is unavailable",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-file-manager-" });

        yield* fs.writeFileString(path.join(dir, "xdg-open"), "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(path.join(dir, "xdg-open"), 0o755);

        const launch = yield* resolveEditorLaunch(
          { cwd: "/tmp/workspace", editor: "file-manager" },
          "linux",
          { PATH: dir, XDG_CURRENT_DESKTOP: "GNOME" },
        );

        assert.deepEqual(launch, {
          command: "xdg-open",
          args: ["/tmp/workspace"],
        });
      }),
  );
});

it("resolveBrowserLaunch maps default browser launchers by platform", () => {
  const target = "https://example.com/some path?name=o'hara";

  assert.deepEqual(resolveBrowserLaunch(target, "darwin").command, "open");
  assert.deepEqual(resolveBrowserLaunch(target, "darwin").args, [target]);
  assert.deepEqual(resolveBrowserLaunch(target, "darwin").options, {
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });

  assert.deepEqual(resolveBrowserLaunch(target, "linux", {}).command, "xdg-open");
  assert.deepEqual(resolveBrowserLaunch(target, "linux", {}).args, [target]);

  const windows = resolveBrowserLaunch(target, "win32", {
    SYSTEMROOT: "C:\\Windows",
  });
  assert.equal(windows.command, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.deepEqual(windows.args, [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-EncodedCommand",
    encodeUtf16LeBase64(
      "$ProgressPreference = 'SilentlyContinue'; Start 'https://example.com/some path?name=o''hara'",
    ),
  ]);
  assert.deepEqual(windows.options, {
    detached: true,
    shell: false,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
});

it("removes the Cafe AppImage runtime from Linux browser launches", () => {
  const appDir = "/tmp/.mount_cafe-code";
  const launch = resolveBrowserLaunch("https://example.com", "linux", {
    APPDIR: appDir,
    APPIMAGE: "/opt/cafe-code/cafe-code.AppImage",
    ELECTRON_RUN_AS_NODE: "1",
    PATH: `${appDir}:${appDir}/usr/sbin:/usr/bin`,
    LD_LIBRARY_PATH: `${appDir}/usr/lib`,
    XDG_DATA_DIRS: `${appDir}/usr/share/:/usr/share`,
  });

  assert.deepEqual(launch.options.env, {
    PATH: "/usr/bin",
    XDG_DATA_DIRS: "/usr/share",
  });
  assert.equal(launch.options.extendEnv, false);
});

it("resolveBrowserLaunch opens through Windows from WSL when not remote", () => {
  const launch = resolveBrowserLaunch("https://example.com", "linux", {
    WSL_DISTRO_NAME: "Ubuntu",
  });
  assert.equal(launch.command, "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe");
  assert.equal(launch.options.detached, true);
});

it("resolveBrowserLaunch keeps xdg-open for WSL over SSH", () => {
  const launch = resolveBrowserLaunch("https://example.com", "linux", {
    WSL_DISTRO_NAME: "Ubuntu",
    SSH_CONNECTION: "client server",
  });
  assert.equal(launch.command, "xdg-open");
});

it("resolveTerminalAvailability only enables Linux terminals when TERMINAL is set", () => {
  assert.deepEqual(resolveTerminalAvailability("linux", {}), {
    available: false,
    label: "Terminal",
    unavailableReason: "$TERMINAL needs to be set.",
  });
  assert.deepEqual(resolveTerminalAvailability("linux", { TERMINAL: "kitty" }), {
    available: true,
    label: "kitty",
  });
  assert.deepEqual(resolveTerminalAvailability("win32", {}), {
    available: true,
    label: "PowerShell",
  });
  assert.deepEqual(resolveTerminalAvailability("darwin", {}), {
    available: true,
    label: "Terminal",
  });
});

it.layer(NodeServices.layer)("resolveTerminalLaunch", (it) => {
  it.effect("maps terminal launches across supported platforms", () =>
    Effect.gen(function* () {
      const cases = [
        {
          name: "Linux TERMINAL",
          cwd: "/tmp/workspace",
          platform: "linux" as const,
          env: { TERMINAL: "wezterm start" },
          expected: { command: "wezterm", args: ["start"], cwd: "/tmp/workspace" },
        },
        {
          name: "Windows PowerShell",
          cwd: "C:\\workspace",
          platform: "win32" as const,
          env: { SYSTEMROOT: "C:\\Windows" },
          expected: {
            command: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
            args: ["-NoExit"],
            cwd: "C:\\workspace",
          },
        },
        {
          name: "macOS Terminal.app",
          cwd: '/tmp/work "space"',
          platform: "darwin" as const,
          env: {},
          expected: {
            command: "osascript",
            args: [
              "-e",
              'tell application "Terminal" to do script "cd \\"/tmp/work \\"space\\"\\""',
            ],
            cwd: '/tmp/work "space"',
          },
        },
      ];

      for (const testCase of cases) {
        const launch = yield* resolveTerminalLaunch(
          { cwd: testCase.cwd },
          testCase.platform,
          testCase.env,
        );
        assert.deepEqual(launch, testCase.expected, testCase.name);
      }

      const missingLinuxTerminal = yield* resolveTerminalLaunch(
        { cwd: "/tmp/workspace" },
        "linux",
        {},
      ).pipe(Effect.result);
      assert.equal(missingLinuxTerminal._tag, "Failure");
      if (missingLinuxTerminal._tag === "Failure") {
        assert.equal(missingLinuxTerminal.failure.message, "$TERMINAL needs to be set.");
      }
    }),
  );
});

it.layer(NodeServices.layer)("detached process launchers", (it) => {
  it.effect("spawn the resolved command and unref the handle", () =>
    Effect.gen(function* () {
      const editorLaunch = { command: process.execPath, args: ["-e", "process.exit(0)"] };
      const terminalLaunch = { ...editorLaunch, cwd: "/tmp/workspace" };
      const cases = [
        {
          name: "browser",
          launch: launchBrowser("https://example.com"),
          expected: resolveBrowserLaunch("https://example.com"),
        },
        {
          name: "editor",
          launch: launchEditorProcess(editorLaunch),
          expected: resolveEditorProcessLaunch(editorLaunch),
        },
        {
          name: "terminal",
          launch: launchTerminalProcess(terminalLaunch),
          expected: resolveTerminalProcessLaunch(terminalLaunch),
        },
      ];

      for (const testCase of cases) {
        let spawnedCommand: ChildProcess.StandardCommand | undefined;
        let didUnref = false;
        const spawnerLayer = Layer.mock(ChildProcessSpawner.ChildProcessSpawner, {
          spawn: (command) =>
            Effect.sync(() => {
              assert.equal(ChildProcess.isStandardCommand(command), true, testCase.name);
              if (!ChildProcess.isStandardCommand(command)) {
                throw new Error("Expected a standard command");
              }
              spawnedCommand = command;
              return makeMockDetachedHandle(() => {
                didUnref = true;
              });
            }),
        });

        const result = yield* testCase.launch.pipe(Effect.provide(spawnerLayer), Effect.result);
        assertSuccess(result, undefined);
        assert.ok(spawnedCommand, testCase.name);
        assert.equal(spawnedCommand.command, testCase.expected.command, testCase.name);
        assert.deepEqual(spawnedCommand.args, testCase.expected.args, testCase.name);
        assert.deepEqual(spawnedCommand.options, testCase.expected.options, testCase.name);
        assert.equal(didUnref, true, testCase.name);
      }
    }),
  );
});

it.layer(NodeServices.layer)("launchEditorProcess", (it) => {
  it.effect("rejects when command does not exist", () =>
    Effect.gen(function* () {
      const spawnerLayer = Layer.mock(ChildProcessSpawner.ChildProcessSpawner, {});
      const result = yield* launchEditorProcess({
        command: `t3code-no-such-command-${yield* nextUUIDv4}`,
        args: [],
      }).pipe(Effect.provide(spawnerLayer), Effect.result);
      assert.equal(result._tag, "Failure");
    }),
  );
});

it("resolveEditorProcessLaunch keeps hostile Windows paths as argv data", () => {
  const hostilePaths = [
    String.raw`C:\work\file" & calc.exe & ".ts`,
    String.raw`C:\work\%COMSPEC%\project^name\file.ts`,
    "C:\\work\\newline\n& whoami\nfile.ts",
    String.raw`\\server\share\folder & powershell -nop -c calc\file.ts`,
  ];

  for (const hostilePath of hostilePaths) {
    const launch = resolveEditorProcessLaunch(
      {
        command: "code",
        args: ["--goto", hostilePath],
      },
      "win32",
    );

    assert.equal(launch.command, "code");
    assert.deepEqual(launch.args, ["--goto", hostilePath]);
    assert.deepEqual(launch.options, {
      detached: true,
      shell: false,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
  }
});

it("resolveTerminalProcessLaunch keeps hostile Windows paths as cwd data", () => {
  const hostilePath = String.raw`C:\work\file" & calc.exe & ".ts`;
  const launch = resolveTerminalProcessLaunch(
    {
      command: "powershell.exe",
      args: ["-NoExit"],
      cwd: hostilePath,
    },
    "win32",
  );

  assert.equal(launch.command, "powershell.exe");
  assert.deepEqual(launch.args, ["-NoExit"]);
  assert.deepEqual(launch.options, {
    cwd: hostilePath,
    detached: true,
    shell: false,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
});

it.layer(NodeServices.layer)("isCommandAvailable", (it) => {
  it.effect("resolves Windows PATH and PATHEXT cases", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-external-launcher-test-" });
      yield* fs.writeFileString(path.join(dir, "code.CMD"), "@echo off\r\n");
      yield* fs.writeFileString(path.join(dir, "npm"), "echo nope\r\n");
      yield* fs.writeFileString(path.join(dir, "my.tool.CMD"), "@echo off\r\n");
      const populatedEnv = {
        PATH: dir,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      } satisfies NodeJS.ProcessEnv;

      const cases = [
        { name: "PATHEXT command", command: "code", env: populatedEnv, expected: true },
        { name: "bare non-executable file", command: "npm", env: populatedEnv, expected: false },
        {
          name: "non-executable suffix gets PATHEXT appended",
          command: "my.tool",
          env: populatedEnv,
          expected: true,
        },
        {
          name: "missing command",
          command: "definitely-not-installed",
          env: { PATH: "", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
          expected: false,
        },
      ];

      for (const testCase of cases) {
        assert.equal(
          isCommandAvailable(testCase.command, { platform: "win32", env: testCase.env }),
          testCase.expected,
          testCase.name,
        );
      }
    }),
  );

  it.effect("uses platform-specific PATH delimiter for platform overrides", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const firstDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-external-launcher-test-" });
      const secondDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-external-launcher-test-" });
      yield* fs.writeFileString(path.join(firstDir, "code.CMD"), "@echo off\r\n");
      yield* fs.writeFileString(path.join(secondDir, "code.CMD"), "MZ");
      const env = {
        PATH: `${firstDir};${secondDir}`,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      } satisfies NodeJS.ProcessEnv;
      assert.equal(isCommandAvailable("code", { platform: "win32", env }), true);
    }),
  );
});

it.layer(NodeServices.layer)("resolveAvailableEditors", (it) => {
  it.effect("returns installed editors for command launches", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-editors-" });

      // Command availability alone is insufficient for a Windows batch shim:
      // this generic catalog fixture models native executable metadata. The
      // recognized and unsupported shim cases above cover their own admission.
      yield* fs.writeFileString(path.join(dir, "code.EXE"), "MZ");
      yield* fs.writeFileString(path.join(dir, "kiro.EXE"), "MZ");
      yield* fs.writeFileString(path.join(dir, "idea.EXE"), "MZ");
      yield* fs.writeFileString(path.join(dir, "explorer.EXE"), "MZ");
      const editors = resolveAvailableEditors("win32", {
        PATH: dir,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      });
      assert.deepEqual(editors, ["kiro", "vscode", "idea", "file-manager"]);
    }),
  );

  it.effect("includes zed when only the zeditor command is installed", () =>
    Effect.sync(() => {
      const editors = resolveAvailableEditors(
        "linux",
        { PATH: "" },
        commandsAvailable("zeditor", "xdg-open"),
      );
      assert.deepEqual(editors, ["zed", "file-manager"]);
    }),
  );

  it("omits file-manager when the platform opener is unavailable", () => {
    const editors = resolveAvailableEditors("linux", {
      PATH: "",
    });
    assert.deepEqual(editors, []);
  });
});
