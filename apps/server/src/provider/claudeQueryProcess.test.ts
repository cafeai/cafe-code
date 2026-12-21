// @effect-diagnostics nodeBuiltinImport:off
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { query, type Options, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  createObservedClaudeQuery,
  makeClaudeQueryProcessObserver,
  resolveClaudeMcpServersDelivery,
  resolveClaudeSettingsDelivery,
} from "./claudeQueryProcess.ts";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn(() => ({})) }));

const mockExecutable = (name: string) =>
  process.platform === "win32" ? `C:\\cafecode-fixture\\${name}` : `/cafecode-fixture/${name}`;

function childFixture(pid: number | undefined = 123) {
  return Object.assign(new EventEmitter(), {
    pid: pid as number | undefined,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true),
  });
}

describe("Claude exact query process observation", () => {
  it("uses private MCP initialize delivery only for qualified stable executable versions", () => {
    for (const version of [
      undefined,
      null,
      "",
      "unknown",
      "2.1.325",
      "2.1.326-rc.1",
      "2.2.0-beta.1",
      "2.1.326+build",
      "v2.1.326",
      "02.1.326",
      "2.1",
      " 2.1.326",
      "2.1.326\n",
      "9007199254740992.1.326",
      "2.1.326" + "0".repeat(64),
    ])
      expect(resolveClaudeMcpServersDelivery(version)).toBe("argv");
    for (const version of ["2.1.326", "2.1.327", "2.2.0", "3.0.0"])
      expect(resolveClaudeMcpServersDelivery(version)).toBe("initialize");
  });

  it("qualifies inline settings separately from MCP and honors incompatible launch flags", () => {
    for (const version of [undefined, "2.1.326", "2.1.327-rc.1", "2.1.400+custom", "2.1.327\n"])
      expect(resolveClaudeSettingsDelivery(version, {})).toBe("argv");
    expect(resolveClaudeSettingsDelivery("2.1.327", {})).toBe("initialize");
    expect(resolveClaudeSettingsDelivery("2.1.353", { chrome: null })).toBe("initialize");
    expect(resolveClaudeSettingsDelivery("2.1.353", { settings: "external.json" })).toBe("argv");
    expect(resolveClaudeSettingsDelivery("2.1.353", { bg: null })).toBe("argv");
    expect(resolveClaudeSettingsDelivery("2.1.353", { worktree: "x", tmux: null })).toBe("argv");
    expect(resolveClaudeSettingsDelivery("2.1.353", { "sdk-url": "remote" })).toBe("argv");
  });

  it("preserves SDK launch arguments, environment, cwd, forwarded signal and hidden piped stdio", async () => {
    const child = childFixture();
    vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcessWithoutNullStreams);
    const stderr: string[] = [];
    const prompt: AsyncIterable<SDKUserMessage> = {
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    };
    const options: Options = {
      cwd: "/synthetic workspace",
      permissionMode: "default",
      stderr: (text) => stderr.push(text),
    };
    const runtime = createObservedClaudeQuery({ prompt, options });
    const forwarded = vi.mocked(query).mock.calls.at(-1)![0];
    expect(forwarded.prompt).toBe(prompt);
    expect(forwarded.options?.permissionMode).toBe("default");
    const signal = new AbortController().signal;
    const env = { ONLY_SYNTHETIC: "literal" };
    const args = ["--resume=literal-id", "argument with spaces", "$(inert)"];
    const hook = forwarded.options!.spawnClaudeCodeProcess!;
    expect(
      hook({
        command: mockExecutable("synthetic-command.exe"),
        args,
        cwd: options.cwd!,
        env,
        signal,
      }),
    ).toBe(child);
    expect(spawn).toHaveBeenLastCalledWith(mockExecutable("synthetic-command.exe"), args, {
      cwd: options.cwd,
      env,
      signal,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stderr.write(Buffer.from([0xe3, 0x81]));
    child.stderr.write(Buffer.from([0x82]));
    expect(stderr.join("")).toBe("あ");
    let exited = false;
    void runtime.waitForExit().then(() => {
      exited = true;
    });
    child.killed = true;
    child.emit("error", new Error("Synthetic forwarded AbortError"));
    await Promise.resolve();
    expect(exited).toBe(false);
    child.emit("exit", null, "SIGTERM");
    await runtime.waitForExit();
    expect(exited).toBe(true);
    expect(() =>
      hook({ command: mockExecutable("replacement.exe"), args: [], env: {}, signal }),
    ).toThrow("replace its bound process");
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  });

  it("reports spawn failure without treating process errors as exit proof", async () => {
    const child = childFixture();
    child.pid = undefined;
    vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcessWithoutNullStreams);
    const observer = makeClaudeQueryProcessObserver(undefined);
    observer.spawnClaudeCodeProcess({
      command: mockExecutable("absent-synthetic-command.exe"),
      args: [],
      env: {},
      signal: new AbortController().signal,
    });
    const failure = new Error("Synthetic ENOENT");
    child.emit("error", failure);
    await expect(observer.waitForExit()).rejects.toBe(failure);
    await observer.waitForSpawnedHandleExit();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  });

  it("rejects waitForExit immediately on synchronous Windows command resolution failure", async () => {
    vi.mocked(spawn).mockClear();
    const observer = makeClaudeQueryProcessObserver(undefined, {
      platform: "win32",
      probeFile: () => false,
    });
    expect(() =>
      observer.spawnClaudeCodeProcess({
        command: "missing-claude",
        args: ["--version"],
        cwd: "C:\\work",
        env: { PATH: "C:\\empty" },
        signal: new AbortController().signal,
      }),
    ).toThrow(/ENOENT/u);
    expect(spawn).not.toHaveBeenCalled();
    await expect(observer.waitForExit()).rejects.toThrow(/ENOENT/u);
    await observer.waitForSpawnedHandleExit();
  });

  it("refuses to treat Windows shell-wrapper exit as exact Claude native exit proof", async () => {
    const child = childFixture();
    vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcessWithoutNullStreams);
    const batchPath = "C:\\Custom\\claude.cmd";
    const observer = makeClaudeQueryProcessObserver(undefined, {
      platform: "win32",
      probeFile: (candidate) => candidate.toLowerCase() === batchPath.toLowerCase(),
      readShimFile: () => "@echo off\r\nset WRAPPER=1\r\nclaude-real.exe %*\r\n",
    });
    observer.spawnClaudeCodeProcess({
      command: batchPath,
      args: ["--version"],
      cwd: "C:\\work",
      env: {},
      signal: new AbortController().signal,
    });
    expect(spawn).toHaveBeenLastCalledWith(
      batchPath,
      ['^^^"--version^^^"'],
      expect.objectContaining({ shell: true }),
    );
    await expect(observer.waitForExit()).rejects.toThrow(/Windows shell wrapper/u);

    let handleSettled = false;
    const handleExitPromise = observer.waitForSpawnedHandleExit().then(() => {
      handleSettled = true;
    });
    await Promise.resolve();
    expect(handleSettled).toBe(false);
    child.emit("exit", 0, null);
    await handleExitPromise;
    expect(handleSettled).toBe(true);
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  });
});
