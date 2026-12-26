// node-pty returns a native TTY stream. We need its write completion event
// to stop a stalled child from accumulating an unbounded input queue.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { ReadStream } from "node:tty";
import * as Effect from "effect/Effect";
import type { IPty } from "node-pty";

export interface TerminalProcess extends Pick<
  IPty,
  "pause" | "resume" | "resize" | "onData" | "onExit"
> {
  readonly send: (data: string) => Effect.Effect<boolean>;
  readonly terminate: () => void;
}
export type SpawnTerminal = (options: {
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
}) => TerminalProcess;

// Never copy the server's provider, session, loader or helper environment.
// Disable shell startup files, readline bindings and persistent history. Bash
// enables job control *after* processing command-line options, so set +m on
// the first prompt to keep ordinary jobs in the PTY's owned process group.
export function terminalEnvironment(env: NodeJS.ProcessEnv) {
  return {
    HOME: env.HOME,
    USER: env.USER,
    PATH: env.PATH ?? "/usr/bin:/bin",
    LANG: env.LANG ?? "en_US.UTF-8",
    SHELL: "/bin/bash",
    INPUTRC: "/dev/null",
    HISTFILE: "/dev/null",
    BASH_SILENCE_DEPRECATION_WARNING: "1",
    PROMPT_COMMAND: `set +m; unset PROMPT_COMMAND; trap 'trap "" HUP; kill -HUP -- -$$' EXIT`,
  };
}

// node-pty starts a new session (forkpty on Linux, POSIX_SPAWN_SETSID
// on macOS). Only the fresh process handle can initiate a group kill.
// No later timer, client-provided PID or global process search is involved.
function terminateGroup(pty: IPty) {
  if (!Number.isSafeInteger(pty.pid) || pty.pid <= 1 || pty.pid === process.pid) return;
  try {
    process.kill(-pty.pid, "SIGKILL");
  } catch {
    // A Linux stop can win the race with forkpty establishing the group.
    pty.kill("SIGKILL");
  }
}

export const loadTerminal = Effect.tryPromise({
  try: async (): Promise<SpawnTerminal> => {
    if (process.platform !== "darwin" && process.platform !== "linux") {
      throw new Error("Terminal unavailable");
    }
    const { spawn } = await import("node-pty");
    return ({ cwd, cols, rows }) => {
      const pty = spawn("/bin/bash", ["--noprofile", "--norc", "-i", "+H"], {
        cwd,
        cols,
        rows,
        name: "xterm-256color",
        env: terminalEnvironment(process.env),
      });
      try {
        // node-pty 1.1's Unix pause() returns the actual duplex TTY. The
        // portable API declares void and write() enqueues indefinitely even
        // after EAGAIN. Fail closed if a different adapter lacks this handle.
        const socket: unknown = pty.pause();
        if (!(socket instanceof ReadStream) || !socket.writable) {
          throw new Error("Terminal unavailable");
        }
        let retired = false;
        pty.onExit(() => {
          retired = true;
        });
        const terminate = () => {
          if (retired) return;
          retired = true;
          try {
            terminateGroup(pty);
          } finally {
            socket.destroy();
          }
        };
        socket.on("error", terminate);
        return {
          onData: pty.onData,
          onExit: pty.onExit,
          pause: () => pty.pause(),
          resume: () => pty.resume(),
          resize: (width, height) => pty.resize(width, height),
          terminate,
          send: (data) =>
            Effect.callback<boolean>((resume) => {
              if (retired || !socket.writable) return resume(Effect.succeed(false));
              socket.write(data, (error) => resume(Effect.succeed(!error && !retired)));
            }),
        };
      } catch {
        terminateGroup(pty);
        throw new Error("Terminal unavailable");
      }
    };
  },
  catch: () => "unavailable" as const,
});
