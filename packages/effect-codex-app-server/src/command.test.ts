import { assert, it, vi } from "vitest";
import { makeCodexCommand, mergePlatformEnvironment } from "./command.ts";

// Count the native resource that the public constructor may consume. No test
// path can reach the host filesystem, while removing the search bound would
// still perform every candidate probe and fail this independent cost assertion.
const candidateProbe = vi.hoisted(() =>
  vi.fn<(candidate: string) => { isFile: () => boolean }>(() => {
    throw new Error("Synthetic absent Windows executable");
  }),
);
vi.mock("node:fs", () => ({ statSync: candidateProbe }));

it.each(["darwin", "linux"] as const)(
  "leaves %s command arguments and options intact",
  (platform) => {
    const args = [
      'mcp_servers.fixture={command="node",args=["bridge with spaces.mjs"]}',
      "",
      "a&b",
    ];
    const options = {
      cwd: "/synthetic/workspace",
      env: { PATH: "/synthetic/bin" },
      detached: true,
    };
    const command = makeCodexCommand("codex.cmd", args, options, platform);
    assert.equal(command.command, "codex.cmd");
    assert.deepEqual(command.args, args);
    assert.equal(command.options.shell, false);
    assert.equal(command.options.cwd, options.cwd);
    assert.deepEqual(command.options.env, options.env);
    assert.equal(command.options.detached, true);
  },
);

it.each(["\u0000", "\r", "\n"])(
  "rejects Windows batch control characters without echoing input",
  (character) => {
    assert.throws(
      () => makeCodexCommand("codex.cmd", [`private${character}input`], {}, "win32"),
      TypeError,
      /^Invalid Windows Codex command argument\.$/u,
    );
  },
);

it("keeps explicit Windows native executables on literal argv", () => {
  const args = ['mcp_servers.fixture={command="node"}', "space & %PATH%", ""];
  const command = makeCodexCommand("C:\\Program Files\\codex.exe", args, {}, "win32");
  assert.equal(command.command, "C:\\Program Files\\codex.exe");
  assert.deepEqual(command.args, args);
  assert.equal(command.options.shell, false);
});

it("skips npm extensionless and PowerShell shims to select codex.cmd on Windows", () => {
  candidateProbe.mockClear();
  const files = new Set([
    "C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex",
    "C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd",
    "C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.ps1",
  ]);
  candidateProbe.mockImplementation((candidate) => ({
    isFile: () => [...files].some((existing) => existing.toLowerCase() === candidate.toLowerCase()),
  }));
  try {
    const command = makeCodexCommand(
      "codex",
      ["--version"],
      {
        cwd: "C:\\work",
        env: {
          PATH: "C:\\Users\\Alice\\AppData\\Roaming\\npm",
          PATHEXT: ".COM;.EXE;.PS1;.BAT;.CMD",
          NoDefaultCurrentDirectoryInExePath: "1",
        },
      },
      "win32",
    );
    assert.equal(command.options.shell, true);
    assert.equal(command.command, "C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.CMD");
    assert.deepEqual(
      candidateProbe.mock.calls.map(([candidate]) => candidate),
      [
        "C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.COM",
        "C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.EXE",
        "C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.BAT",
        "C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.CMD",
      ],
    );
  } finally {
    candidateProbe.mockReset();
  }
});

it("selects native codex.exe shell-free even when an extensionless sibling exists", () => {
  candidateProbe.mockClear();
  const files = new Set(["C:\\tools\\codex", "C:\\tools\\codex.exe"]);
  candidateProbe.mockImplementation((candidate) => ({
    isFile: () => [...files].some((existing) => existing.toLowerCase() === candidate.toLowerCase()),
  }));
  try {
    const command = makeCodexCommand(
      "codex",
      ["app-server"],
      {
        cwd: "C:\\work",
        env: {
          PATH: "C:\\tools",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
          NoDefaultCurrentDirectoryInExePath: "1",
        },
      },
      "win32",
    );
    assert.equal(command.options.shell, false);
    assert.equal(command.command, "C:\\tools\\codex.EXE");
    assert.deepEqual(command.args, ["app-server"]);
  } finally {
    candidateProbe.mockReset();
  }
});

it("refuses an unresolved Windows command before shell admission", () => {
  // No current-directory or PATH candidate is admitted on any test host. The
  // shell operator is deliberately a separate argv token: a returned raw-shell
  // command would let it execute even when the provider itself was absent.
  // Refusing construction protects the production spawn boundary without
  // launching a shell, a provider, or even a synthetic side-effect command.
  assert.throws(
    () =>
      makeCodexCommand(
        "unavailable-cafe-fixture-codex",
        ["&", "synthetic-side-effect-must-not-run"],
        { env: { PATH: "", NoDefaultCurrentDirectoryInExePath: "1" } },
        "win32",
      ),
    TypeError,
    /^Unsupported or unavailable Windows Codex command\.$/u,
  );
});

it.each(["C:codex", "C:"])(
  "refuses drive-relative Windows command %j before probing a PATH replacement",
  (command) => {
    candidateProbe.mockClear();
    // Only the unrelated PATH executable exists in this inert filesystem. The
    // explicit C: spelling must not become a bare-name search that selects it.
    // A foreign host uses the same Windows path grammar without any native IO.
    candidateProbe.mockImplementation((candidate) => ({
      isFile: () => candidate === "C:\\tools\\codex.EXE",
    }));
    try {
      assert.throws(
        () =>
          makeCodexCommand(
            command,
            ["&", "synthetic-side-effect-must-not-run"],
            {
              cwd: "C:\\work",
              env: {
                PATH: "C:\\tools",
                PATHEXT: ".EXE",
                NoDefaultCurrentDirectoryInExePath: "1",
              },
            },
            "win32",
          ),
        TypeError,
        /^Unsupported or unavailable Windows Codex command\.$/u,
      );
      assert.equal(candidateProbe.mock.calls.length, 0);
    } finally {
      // Retire this test's successful-file observation even when the refusal
      // assertion fails, restoring the original all-absent fixture behavior.
      candidateProbe.mockReset();
    }
  },
);

it("bounds Windows PATH and PATHEXT candidate probes before refusing a missing command", () => {
  candidateProbe.mockClear();
  // These 1,025 short, distinct directories and the four supported Windows
  // extensions require 4,100 probes, exceeding the 4,096 candidate budget while
  // staying well below the 32,767-character input length limit.
  const environment = {
    PATH: Array.from({ length: 1025 }, (_, index) => `C:\\fixture${index}`).join(";"),
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    NoDefaultCurrentDirectoryInExePath: "1",
  };
  assert.throws(
    () => makeCodexCommand("missing-fixture-codex", [], { env: environment }, "win32"),
    TypeError,
    /^Unsupported or unavailable Windows Codex command\.$/u,
  );
  assert.equal(candidateProbe.mock.calls.length, 0);
});

it("counts only supported Windows extensions against the 4,096 probe budget", () => {
  candidateProbe.mockReset();
  candidateProbe.mockImplementation((candidate) => ({
    isFile: () => candidate === "C:\\fixture0\\codex.EXE",
  }));
  try {
    // 320 directories * 4 supported extensions = 1,280 probes (within 4,096),
    // even though PATHEXT lists 12 total entries (320 * 13 would exceed 4,096).
    const environment = {
      PATH: Array.from({ length: 320 }, (_, index) => `C:\\fixture${index}`).join(";"),
      PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC;.PS1",
      NoDefaultCurrentDirectoryInExePath: "1",
    };
    const command = makeCodexCommand("codex", ["--version"], { env: environment }, "win32");
    assert.equal(command.command, "C:\\fixture0\\codex.EXE");
    assert.equal(command.options.shell, false);
  } finally {
    candidateProbe.mockReset();
  }
});

it("resolves bare Codex from absolute PATH only across different cwds, relative PATH, and forward-slash UNC entries", () => {
  candidateProbe.mockReset();
  const files = new Set([
    "C:\\Users\\Amy\\AppData\\Roaming\\npm\\codex.CMD",
    "D:\\work\\codex.EXE",
    "D:\\work\\codex.cmd",
    "D:\\work\\bin\\codex.EXE",
    "\\\\host\\share\\bin\\codex.EXE",
  ]);
  candidateProbe.mockImplementation((candidate) => ({
    isFile: () => [...files].some((existing) => existing.toLowerCase() === candidate.toLowerCase()),
  }));
  try {
    for (const pathValue of [
      "C:\\Users\\Amy\\AppData\\Roaming\\npm",
      "bin;C:\\Users\\Amy\\AppData\\Roaming\\npm",
      '"";C:\\Users\\Amy\\AppData\\Roaming\\npm',
    ]) {
      const command = makeCodexCommand(
        "codex",
        ["--version"],
        {
          cwd: "D:\\work",
          env: { PATH: pathValue, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        },
        "win32",
      );
      assert.equal(command.command, "C:\\Users\\Amy\\AppData\\Roaming\\npm\\codex.CMD");
      assert.equal(command.options.shell, true);
    }

    const uncCommand = makeCodexCommand(
      "codex",
      ["--version"],
      {
        cwd: "D:\\work",
        env: {
          PATH: "//host/share/bin;C:\\Users\\Amy\\AppData\\Roaming\\npm",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        },
      },
      "win32",
    );
    assert.equal(uncCommand.command, "\\\\host\\share\\bin\\codex.EXE");
    assert.equal(uncCommand.options.shell, false);

    // Bare explicit `.cmd` also resolves from absolute PATH rather than shadowing from cwd.
    const bareBatch = makeCodexCommand(
      "codex.cmd",
      ["--version"],
      {
        cwd: "D:\\work",
        env: {
          PATH: "C:\\Users\\Amy\\AppData\\Roaming\\npm",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        },
      },
      "win32",
    );
    assert.equal(bareBatch.command, "C:\\Users\\Amy\\AppData\\Roaming\\npm\\codex.cmd");
    assert.equal(bareBatch.options.shell, true);

    // Bare explicit `.exe` resolves from absolute PATH rather than shadowing from cwd.
    const bareNative = makeCodexCommand(
      "codex.exe",
      ["--version"],
      {
        cwd: "D:\\work",
        env: {
          PATH: "//host/share/bin;C:\\Users\\Amy\\AppData\\Roaming\\npm",
        },
      },
      "win32",
    );
    assert.equal(bareNative.command, "\\\\host\\share\\bin\\codex.exe");
    assert.equal(bareNative.options.shell, false);

    // Unresolved bare `.exe`/`.com`/`.cmd`/`.bat` fail closed when present only
    // in cwd and absent from absolute PATH, never falling back to libuv/cmd.exe.
    for (const bareCommand of ["codex.exe", "codex.com", "codex.cmd", "codex.bat"]) {
      assert.throws(
        () =>
          makeCodexCommand(
            bareCommand,
            ["--version"],
            {
              cwd: "D:\\work",
              env: { PATH: "C:\\Empty" },
            },
            "win32",
          ),
        TypeError,
        /^Unsupported or unavailable Windows Codex command\.$/u,
      );
    }
  } finally {
    candidateProbe.mockReset();
  }
});

it.each([
  "",
  "C:\\fixture\\codex.ps1",
  "C:codex.exe",
  "C:codex.cmd",
  "\\Tools\\codex.exe",
  "/Tools/codex.exe",
  "\\Tools\\codex.cmd",
  "/Tools/codex.cmd",
  "\\Tools\\codex",
  "/Tools/codex",
])(
  "refuses unsupported Windows command spelling %j without searching for a replacement",
  (command) => {
    candidateProbe.mockClear();
    assert.throws(
      () =>
        makeCodexCommand(
          command,
          ["&", "synthetic-side-effect-must-not-run"],
          { env: { PATH: "C:\\fixture", PATHEXT: ".EXE;.CMD" } },
          "win32",
        ),
      TypeError,
      /^Unsupported or unavailable Windows Codex command\.$/u,
    );
    assert.equal(candidateProbe.mock.calls.length, 0);
  },
);

it.each(["command", "PATH", "PATHEXT"] as const)(
  "refuses oversized Windows %s input without native filesystem probes",
  (name) => {
    candidateProbe.mockClear();
    assert.throws(
      () =>
        makeCodexCommand(
          name === "command" ? "x".repeat(32_768) : "missing-fixture-codex",
          [],
          {
            env: {
              PATH: "C:\\fixture",
              PATHEXT: ".EXE",
              NoDefaultCurrentDirectoryInExePath: "1",
              ...(name === "command"
                ? {}
                : {
                    [name]: name === "PATHEXT" ? `.${"x".repeat(32_767)}` : "x".repeat(32_768),
                  }),
            },
          },
          "win32",
        ),
      TypeError,
      /^Unsupported or unavailable Windows Codex command\.$/u,
    );
    assert.equal(candidateProbe.mock.calls.length, 0);
  },
);

it("replaces inherited Windows case variants when merging Codex environment overrides", () => {
  const merged = mergePlatformEnvironment(
    { Path: "C:\\Inherited", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    { path: "D:\\Instance" },
    "win32",
  );
  assert.deepEqual(
    Object.keys(merged).filter((key) => key.toUpperCase() === "PATH"),
    ["path"],
  );
  assert.equal(merged.path, "D:\\Instance");

  const siblingTombstone = mergePlatformEnvironment(
    { Path: "C:\\Inherited", openai_api_key: "sk-parent" },
    { PATH: "C:\\Managed;C:\\Inherited", Path: undefined, OPENAI_API_KEY: undefined },
    "win32",
  );
  assert.deepEqual(
    Object.keys(siblingTombstone).filter((key) => key.toUpperCase() === "PATH"),
    ["PATH"],
  );
  assert.equal(siblingTombstone.PATH, "C:\\Managed;C:\\Inherited");
  assert.equal("openai_api_key" in siblingTombstone, false);
  assert.equal("OPENAI_API_KEY" in siblingTombstone, false);

  const clearedPath = mergePlatformEnvironment({ Path: "C:\\Inherited" }, { path: "" }, "win32");
  assert.deepEqual(
    Object.keys(clearedPath).filter((key) => key.toUpperCase() === "PATH"),
    ["path"],
  );
  assert.equal(clearedPath.path, "");

  const posixMerged = mergePlatformEnvironment(
    { Path: "/inherited", PATH: "/usr/bin" },
    { path: "/instance" },
    "darwin",
  );
  assert.deepEqual(posixMerged, {
    Path: "/inherited",
    PATH: "/usr/bin",
    path: "/instance",
  });
});
