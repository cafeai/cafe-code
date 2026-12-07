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
} from "./claudeQueryProcess.ts";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn(() => ({})) }));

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
    expect(hook({ command: "synthetic command", args, cwd: options.cwd!, env, signal })).toBe(
      child,
    );
    expect(spawn).toHaveBeenLastCalledWith("synthetic command", args, {
      cwd: options.cwd,
      env,
      signal,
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
    expect(() => hook({ command: "replacement", args: [], env: {}, signal })).toThrow(
      "replace its bound process",
    );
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
      command: "absent synthetic command",
      args: [],
      env: {},
      signal: new AbortController().signal,
    });
    const failure = new Error("Synthetic ENOENT");
    child.emit("error", failure);
    await expect(observer.waitForExit()).rejects.toBe(failure);
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  });

  it("tracks stdin queued depth and observes outer MCP control_cancel_request frames without replacing child or dropping stdout", async () => {
    const child = childFixture();
    vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcessWithoutNullStreams);
    const cancels: Array<{ serverName: string; messageId: string | number }> = [];
    const observer = makeClaudeQueryProcessObserver(undefined, (serverName, messageId) => {
      cancels.push({ serverName, messageId });
    });
    const returned = observer.spawnClaudeCodeProcess({
      command: "synthetic command",
      args: [],
      env: {},
      signal: new AbortController().signal,
    });
    expect(returned).toBe(child);

    // Measure queued stdin depth when writes back up in the stream buffer.
    child.stdin.cork();
    child.stdin.write("x".repeat(4096));
    expect(observer.getStdinQueuedBytes()).toBe(4096);
    child.stdin.uncork();

    // Write BEFORE a data listener attaches, then verify both SDK consumer and observer see all lines.
    const receivedChunks: string[] = [];
    const req1 = JSON.stringify({
      type: "control_request",
      request_id: "ctrl-1",
      request: {
        subtype: "mcp_message",
        server_name: "cafe-code-a",
        message: { jsonrpc: "2.0", id: 7, method: "tools/call", params: {} },
      },
    });
    const req2Oversized = JSON.stringify({
      type: "control_request",
      request_id: "ctrl-2",
      request: {
        subtype: "mcp_message",
        server_name: "cafe-code-b",
        message: {
          jsonrpc: "2.0",
          id: "big-id",
          method: "tools/call",
          params: { payload: "p".repeat(80_000) },
        },
      },
    });
    const cancel2 = JSON.stringify({
      type: "control_cancel_request",
      request_id: "ctrl-2",
    });
    child.stdout.write(`${req1}\n`);
    child.stdout.on("data", (chunk: Buffer | string) => {
      receivedChunks.push(chunk.toString("utf8"));
    });
    // Wait for nextTick delivery of req1 and its subsequent sameTurn clear.
    await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));

    // Cross-turn cancellation fires immediately; same-chunk oversized request+cancel fires after one turn.
    child.stdout.write(
      `${JSON.stringify({ type: "control_cancel_request", request_id: "ctrl-1" })}\n`,
    );
    expect(cancels).toEqual([{ serverName: "cafe-code-a", messageId: 7 }]);

    child.stdout.write(`${req2Oversized}\n${cancel2}\n`);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(cancels).toEqual([
      { serverName: "cafe-code-a", messageId: 7 },
      { serverName: "cafe-code-b", messageId: "big-id" },
    ]);
    expect(receivedChunks.join("")).toContain('"request_id":"ctrl-1"');
    expect(receivedChunks.join("")).toContain('"request_id":"ctrl-2"');

    child.emit("exit", 0, null);
    await observer.waitForExit();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  });
});
