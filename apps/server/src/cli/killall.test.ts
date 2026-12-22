import { assert, describe, it } from "@effect/vitest";

import {
  classifyCafeKillallProcess,
  parsePosixProcessList,
  parseWindowsProcessList,
  selectCafeKillallTargets,
  type CafeKillallProcessSnapshot,
} from "./killall.ts";

const processSnapshot = (
  command: string,
  overrides: Partial<CafeKillallProcessSnapshot> = {},
): CafeKillallProcessSnapshot => ({
  pid: overrides.pid ?? 100,
  ppid: overrides.ppid ?? 1,
  command,
});

describe("killall process matching", () => {
  it("parses POSIX process rows", () => {
    const processes = parsePosixProcessList(`
        101     1 /usr/bin/node /repo/cafe-code/apps/server/dist/bin.mjs serve
        102   101 /Electron /repo/cafe-code/apps/server/dist/bin.mjs provider-daemon --bootstrap-fd 3
      `);

    assert.deepEqual(processes, [
      {
        pid: 101,
        ppid: 1,
        command: "/usr/bin/node /repo/cafe-code/apps/server/dist/bin.mjs serve",
      },
      {
        pid: 102,
        ppid: 101,
        command:
          "/Electron /repo/cafe-code/apps/server/dist/bin.mjs provider-daemon --bootstrap-fd 3",
      },
    ]);
  });

  it("parses Windows process rows from PowerShell JSON", () => {
    const processes = parseWindowsProcessList(
      JSON.stringify({
        ProcessId: 201,
        ParentProcessId: 1,
        Name: "node.exe",
        CommandLine:
          "node C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@cafeai\\cafe-code\\dist\\bin.mjs serve",
      }),
    );

    assert.deepEqual(processes, [
      {
        pid: 201,
        ppid: 1,
        command:
          "node C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@cafeai\\cafe-code\\dist\\bin.mjs serve",
      },
    ]);
  });

  it("classifies Cafe Code server, provider, desktop, and launcher processes", () => {
    assert.equal(
      classifyCafeKillallProcess(
        processSnapshot("/usr/bin/node /repo/cafe-code/apps/server/dist/bin.mjs serve"),
      ),
      "server",
    );
    assert.equal(
      classifyCafeKillallProcess(
        processSnapshot(
          "/Electron /Applications/Cafe Code.app/Contents/Resources/app.asar/apps/server/dist/bin.mjs provider-daemon --bootstrap-fd 3",
        ),
      ),
      "provider-runtime",
    );
    assert.equal(
      classifyCafeKillallProcess(
        processSnapshot(
          "/repo/cafe-code/apps/desktop/node_modules/electron/dist/electron dist-electron/main.cjs",
        ),
      ),
      "desktop-client",
    );
    assert.equal(
      classifyCafeKillallProcess(
        processSnapshot("/usr/bin/node /repo/cafe-code/apps/desktop/scripts/start-electron.mjs"),
      ),
      "launcher",
    );
  });

  it("does not match unrelated commands that mention Cafe Code as an argument", () => {
    assert.equal(classifyCafeKillallProcess(processSnapshot("rg cafe-code")), null);
    assert.equal(
      classifyCafeKillallProcess(processSnapshot("node /tmp/script.js cafe-code")),
      null,
    );
    assert.equal(
      classifyCafeKillallProcess(processSnapshot("node /tmp/other/dist/bin.mjs serve")),
      null,
    );
  });

  it("excludes the current killall process and ancestors, then orders children first", () => {
    const processes: ReadonlyArray<CafeKillallProcessSnapshot> = [
      processSnapshot("/bin/zsh", { pid: 1, ppid: 0 }),
      processSnapshot("node /repo/cafe-code/apps/server/src/launcher.ts killall", {
        pid: 10,
        ppid: 1,
      }),
      processSnapshot("node /repo/cafe-code/apps/server/dist/bin.mjs killall", {
        pid: 11,
        ppid: 10,
      }),
      processSnapshot(
        "/repo/cafe-code/apps/desktop/node_modules/electron/dist/electron dist-electron/main.cjs",
        { pid: 20, ppid: 1 },
      ),
      processSnapshot("/Electron /repo/cafe-code/apps/server/dist/bin.mjs --bootstrap-fd 3", {
        pid: 21,
        ppid: 20,
      }),
      processSnapshot(
        "/Electron /repo/cafe-code/apps/server/dist/bin.mjs provider-daemon --bootstrap-fd 3",
        { pid: 22, ppid: 20 },
      ),
    ];

    const targets = selectCafeKillallTargets(processes, {
      currentPid: 11,
      currentParentPid: 10,
    });

    assert.deepEqual(
      targets.map((target) => [target.pid, target.role]),
      [
        [21, "server"],
        [22, "provider-runtime"],
        [20, "desktop-client"],
      ],
    );
    // Planned restarts give the owning desktop and backend their shutdown
    // window before touching provider runtimes. Ancestor protection still
    // applies, and the emergency command above remains children-first.
    assert.deepEqual(
      selectCafeKillallTargets(processes, {
        currentPid: 11,
        currentParentPid: 10,
        graceful: true,
      }).map((target) => [target.pid, target.role]),
      [
        [20, "desktop-client"],
        [21, "server"],
        [22, "provider-runtime"],
      ],
    );
  });

  it("matches every real Cafe Code process shape across platforms and launch modes", () => {
    const expectedMatches: ReadonlyArray<readonly [string, string]> = [
      // Packaged macOS main & helpers
      ["/Applications/Cafe Code.app/Contents/MacOS/Cafe Code", "desktop-client"],
      [
        "/Applications/Cafe Code (Alpha).app/Contents/MacOS/Cafe Code (Alpha) --cafe-debug",
        "desktop-client",
      ],
      [
        "/Applications/Cafe Code (Nightly).app/Contents/Frameworks/Cafe Code (Nightly) Helper (Renderer).app/Contents/MacOS/Cafe Code (Nightly) Helper (Renderer) --type=renderer --lang=en-US",
        "desktop-client",
      ],
      [
        "/Applications/Cafe Code.app/Contents/Frameworks/Cafe Code Helper (GPU).app/Contents/MacOS/Cafe Code Helper (GPU) --type=gpu-process",
        "desktop-client",
      ],
      // Packaged Linux main, helpers, and AppImage
      ["/opt/Cafe Code/cafe-code", "desktop-client"],
      ["/opt/Cafe Code/cafe-code --type=renderer --lang=en-US", "desktop-client"],
      ["/home/alice/.local/bin/Cafe-Code-0.2.5-x86_64.AppImage", "desktop-client"],
      ["/tmp/.mount_Cafe-CAbc123/cafe-code --type=gpu-process", "desktop-client"],
      // Packaged Windows main & helpers (quoted and unquoted with spaces)
      ['"C:\\Users\\alice\\AppData\\Local\\Programs\\Cafe Code\\Cafe Code.exe"', "desktop-client"],
      [
        "C:\\Program Files\\Cafe Code (Alpha)\\Cafe Code (Alpha).exe --type=renderer",
        "desktop-client",
      ],
      [
        "C:\\Users\\alice\\AppData\\Local\\Programs\\Cafe Code (Nightly)\\Cafe Code (Nightly).exe",
        "desktop-client",
      ],
      // Source Debug macOS LaunchServices native host, Electron main, and helpers
      [
        "/Users/alice/Library/Application Support/Cafe Code Source Hosts/v2-arm64/Cafe Code (Debug).app/Contents/MacOS/Cafe Code (Debug) --cafe-source-runtime /Users/alice/work/cafe-code/apps/desktop/.electron-runtime/debug-runtime-v2/Cafe Code (Debug).app --cafe-source-entry /Users/alice/work/cafe-code/apps/desktop/dist-electron/main.cjs",
        "desktop-client",
      ],
      [
        "/Users/alice/work/my-checkout/apps/desktop/.electron-runtime/debug-runtime-v2/Cafe Code (Debug).app/Contents/MacOS/Electron /Users/alice/work/my-checkout/apps/desktop/dist-electron/main.cjs",
        "desktop-client",
      ],
      [
        "/Users/alice/work/my-checkout/apps/desktop/.electron-runtime/debug-runtime-v2/Cafe Code (Debug).app/Contents/Frameworks/Electron Helper (Renderer).app/Contents/MacOS/Electron Helper (Renderer) --type=renderer",
        "desktop-client",
      ],
      // Source Linux/Windows copied Electron runtime and dev launcher Electron
      [
        "/home/alice/work/checkout/apps/desktop/.electron-runtime/reduced-v1/linux-x64-0123456789abcdef/electron dist-electron/main.cjs",
        "desktop-client",
      ],
      [
        "/home/alice/work/checkout/apps/desktop/.electron-runtime/reduced-v1/linux-x64-0123456789abcdef/electron --type=gpu-process",
        "desktop-client",
      ],
      [
        "/home/alice/work/checkout/apps/desktop/node_modules/electron/dist/electron --cafecode-dev-root=/home/alice/work/checkout/apps/desktop dist-electron/main.cjs",
        "desktop-client",
      ],
      // Backend child (packaged macOS, source Debug macOS, packaged Windows)
      [
        "/Applications/Cafe Code.app/Contents/MacOS/Cafe Code /Applications/Cafe Code.app/Contents/Resources/app.asar/apps/server/dist/bin.mjs --bootstrap-fd 3",
        "server",
      ],
      [
        "/Users/alice/work/my-checkout/apps/desktop/.electron-runtime/debug-runtime-v2/Cafe Code (Debug).app/Contents/MacOS/Electron /Users/alice/work/my-checkout/apps/server/dist/bin.mjs --bootstrap-fd 3",
        "server",
      ],
      [
        "C:\\Users\\alice\\AppData\\Local\\Programs\\Cafe Code\\Cafe Code.exe C:\\Users\\alice\\AppData\\Local\\Programs\\Cafe Code\\resources\\app.asar\\apps\\server\\dist\\bin.mjs --bootstrap-fd 3",
        "server",
      ],
      // Provider daemon and provider supervisor
      [
        "/Applications/Cafe Code (Alpha).app/Contents/MacOS/Cafe Code (Alpha) /Applications/Cafe Code (Alpha).app/Contents/Resources/app.asar/apps/server/dist/bin.mjs provider-daemon --bootstrap-fd 3",
        "provider-runtime",
      ],
      [
        "/Users/alice/work/my-checkout/apps/desktop/.electron-runtime/debug-runtime-v2/Cafe Code (Debug).app/Contents/MacOS/Electron /Users/alice/work/my-checkout/apps/server/dist/bin.mjs provider-daemon --bootstrap-fd 3",
        "provider-runtime",
      ],
      [
        '"C:\\Users\\alice\\AppData\\Local\\Programs\\Cafe Code\\Cafe Code.exe" "C:\\Users\\alice\\AppData\\Local\\Programs\\Cafe Code\\resources\\app.asar\\apps\\server\\dist\\bin.mjs" provider-supervisor --bootstrap-fd 3',
        "provider-runtime",
      ],
      [
        "/usr/bin/node /repo/cafe-code/apps/server/dist/bin.mjs provider-supervisor --bootstrap-fd 3",
        "provider-runtime",
      ],
      // Direct Node / CLI server invocations
      ["node apps/server/src/bin.ts serve", "server"],
      ["node apps/server/dist/bin.mjs serve", "server"],
      ["/usr/bin/node --enable-source-maps /repo/cafe-code/apps/server/src/bin.ts serve", "server"],
      ["/usr/local/bin/cafe-code-server serve", "server"],
      ["node /usr/local/bin/cafe-code-server serve", "server"],
      [
        "node C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@cafeai\\cafe-code\\dist\\bin.mjs serve",
        "server",
      ],
      // CLI and source launchers
      ["/usr/local/bin/cafe-code", "launcher"],
      ["node /usr/local/lib/node_modules/@cafeai/cafe-code/dist/launcher.mjs", "launcher"],
      ["node /repo/cafe-code/apps/server/src/launcher.ts", "launcher"],
      ["/usr/bin/node /repo/cafe-code/apps/desktop/scripts/start-electron.mjs", "launcher"],
      [
        "/usr/bin/node /repo/cafe-code/apps/desktop/scripts/start-electron-launchservices.mjs",
        "launcher",
      ],
      ["/usr/bin/node /repo/cafe-code/apps/desktop/scripts/dev-electron.mjs", "launcher"],
      ["/usr/bin/node /repo/cafe-code/apps/desktop/scripts/dev.mjs", "launcher"],
      [
        "/usr/bin/node /usr/local/lib/node_modules/@cafeai/cafe-code/dist/apps/desktop/scripts/start-electron.mjs",
        "launcher",
      ],
    ];

    for (const [command, expectedRole] of expectedMatches) {
      assert.equal(
        classifyCafeKillallProcess(processSnapshot(command)),
        expectedRole,
        `expected ${expectedRole} for: ${command}`,
      );
    }
  });

  it("rejects unrelated apps, editors, tools, and trailing Cafe path arguments", () => {
    const nonMatches = [
      "electron dist-electron/main.cjs",
      "/Users/alice/other-app/node_modules/electron/dist/electron dist-electron/main.cjs",
      "/Applications/Cafe Notes.app/Contents/MacOS/Cafe Notes",
      "/Users/alice/my-cafe-pos/node_modules/electron/dist/electron dist-electron/main.cjs",
      "/Applications/Visual Studio Code.app/Contents/MacOS/Electron /Users/alice/work/cafe-code",
      "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin) /Applications/Visual Studio Code.app/Contents/Resources/app/extensions/node_modules/typescript/lib/tsserver.js --project /Users/alice/work/cafe-code",
      "node tool --cwd /x/cafe-code",
      "node /Users/alice/other/tool.mjs /Users/alice/cafe-code/apps/server/dist/bin.mjs",
      "vim /Users/alice/work/cafe-code/apps/server/src/bin.ts",
      "/usr/bin/vim /Applications/Cafe Code.app/Contents/MacOS/Cafe Code",
      "grep -rn cafe-code /Users/alice/work/cafe-code",
      "tail -f /Users/alice/.cafe-code/.debug/restart-logs/source-launch.stdout.log",
      "git -C /Users/alice/work/cafe-code status",
      "/usr/bin/open -a /Applications/Cafe Code.app/Contents/MacOS/Cafe Code",
      "node -e \"console.log('/repo/cafe-code/apps/server/dist/bin.mjs')\"",
      "electron /Users/alice/other-app/dist-electron/main.cjs --cwd /Users/alice/work/cafe-code",
    ];

    for (const command of nonMatches) {
      assert.equal(
        classifyCafeKillallProcess(processSnapshot(command)),
        null,
        `expected null for: ${command}`,
      );
    }
  });
});
