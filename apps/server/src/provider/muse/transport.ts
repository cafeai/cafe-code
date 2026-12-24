import { resolveCommandPath } from "@cafecode/shared/shell";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
// Native MSP owns one child and must join its 'close' after the final pipe bytes.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { spawn } from "node:child_process";
// MSP 1.5 commands require UUIDv7, including interrupt and approval actions.
import { randomUUIDv7 } from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { isAbsolute } from "node:path";
import { APPLICATION_VERSION } from "../../applicationVersion.ts";
import { expandHomePath } from "../../pathExpansion.ts";
import { deletePlatformEnvKey, setPlatformEnvValue } from "../ProviderInstanceEnvironment.ts";
import {
  isAbsoluteMuseHome,
  isMuseAccountOverride,
  museDataDirectory,
  musePrivateHomeEnvironment,
  prepareMusePrivateHome,
} from "./profile.ts";

export const museCommandId = Effect.sync((): string => randomUUIDv7());

const messages = {
  missing: "Install Muse Code or select its executable in Settings.",
  incompatible: "This Muse CLI does not match Cafe's supported Muse Code 1.5.1 protocol.",
  profile: "Muse could not verify the selected private profile. Check this account in Settings.",
  busy: "Could not reserve this Muse profile. Finish signing in or out before starting a chat.",
  closed: "The Muse process ended before completing the request.",
  rejected: "Muse declined the request.",
  timeout: "Muse did not confirm the request in time. Check the conversation before retrying.",
  invalid: "Muse returned an invalid protocol message.",
  overflow: "Muse exceeded the session transport limit.",
} as const;

export class MuseTransportError extends Data.TaggedError("MuseTransportError")<{
  readonly reason: keyof typeof messages;
}> {
  override get message() {
    return messages[this.reason];
  }
}
const error = (reason: keyof typeof messages) => new MuseTransportError({ reason });
export type MuseRequest = (
  method: string,
  params: Readonly<Record<string, unknown>>,
) => Effect.Effect<unknown, MuseTransportError>;
export interface MuseHost {
  readonly request: MuseRequest;
  readonly home: string;
  readonly version: string;
  readonly closed: boolean;
}
export interface MuseFrame {
  readonly method: string;
  readonly params: unknown;
  readonly bytes: number;
  readonly reply?: (presented: boolean) => void;
}
export interface MuseHostOptions {
  readonly binaryPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly nativeHome?: string | undefined;
  readonly cwd: string;
  readonly discovery: boolean;
  readonly sessionMcp?: boolean;
  readonly onNotification?: (method: string, params: unknown) => void;
  readonly onFrame?: (frame: MuseFrame) => boolean;
  readonly onClose?: () => void;
}

// The billing and permission checks use the experimental export as well as the
// stable MSP 1.5.1 schema. A compatible stable epoch alone cannot verify them.
const Hello = Schema.Struct({
  serverInfo: Schema.Struct({ name: Schema.Literal("muse"), version: Schema.NonEmptyString }),
  museHome: Schema.NonEmptyString,
  experimentalApi: Schema.Literal(true),
  grantedCapabilities: Schema.optionalKey(Schema.Array(Schema.String)),
  sessionDurability: Schema.Literals(["durable", "ephemeral"]),
  schema: Schema.Struct({
    version: Schema.Literal(1),
    compatibilityEpoch: Schema.Literal(2),
    fingerprint: Schema.Literal(
      "sha256:33703b4303bfe0605a52bb2b29607a34709f1cc25acc4e429b320079c97759d2",
    ),
    experimentalFingerprint: Schema.Literal(
      "sha256:25544b836f94c986c64e57467dbcd5b09c1db58aaba0e863dab51f479b2aa9cf",
    ),
  }),
});
const isHello = Schema.is(Hello);
const parse = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encode = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
// One prompt may contain 20 MiB of images expanded to base64. Limit retained
// partial lines, outstanding commands and write buffering independently.
const MAX_FRAME = 32 * 1024 * 1024;
const MAX_REQUESTS = 8;
type Response = (result: Effect.Effect<unknown, MuseTransportError>) => void;

// MSP is newline-delimited JSON-RPC. We intentionally own this small subset
// directly: no reconnect, auto-recovery, replay or SDK-owned child on lost ACK.
function connect(options: MuseHostOptions) {
  const env = { ...options.env };
  deletePlatformEnvKey(env, "META_API_KEY");
  setPlatformEnvValue(env, "MUSE_NO_AUTO_UPDATE", "1");
  const binary = resolveCommandPath(expandHomePath(options.binaryPath), {
    env: { ...env, PATHEXT: ".EXE" },
  });
  if (!binary || !isAbsolute(binary)) throw error("missing");
  const child = spawn(
    binary,
    [
      "serve",
      "--provider",
      "meta",
      "--contributor-mode",
      "off",
      // The host fixes trust and shell confinement before the session's
      // :unrestricted profile is selected. Probes and login have no workspace.
      ...(options.discovery ? ["--no-session-log"] : ["--trust-workspace", "--disable-sandbox"]),
    ],
    {
      env,
      cwd: options.cwd,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  const pending = new Map<number, Response>();
  let sequence = 0;
  let closing = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let termTimer: ReturnType<typeof setTimeout> | undefined;
  let joined = false;
  const nativeClose = new Promise<void>((resolve) => {
    child.once("close", () => {
      joined = true;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      failPending(error("closed"));
      resolve();
      options.onClose?.();
    });
  });
  function failPending(cause: MuseTransportError) {
    closing = true;
    for (const respond of pending.values()) respond(Effect.fail(cause));
    pending.clear();
  }
  function close(cause = error("closed")) {
    if (!closing) {
      failPending(cause);
      child.stdin.end();
      // Closing stdin requests a clean MSP shutdown. Escalate only against
      // this held child before its native exit, and still await pipe closure.
      const signal = (name: "SIGTERM" | "SIGKILL") => {
        if (!joined && child.exitCode === null && child.signalCode === null) child.kill(name);
      };
      // @effect-diagnostics-next-line globalTimers:off
      termTimer = setTimeout(() => signal("SIGTERM"), 1500);
      // @effect-diagnostics-next-line globalTimers:off
      killTimer = setTimeout(() => signal("SIGKILL"), 4000);
    }
    return nativeClose;
  }
  function write(body: Record<string, unknown>) {
    if (closing) return false;
    try {
      const line = encode({ jsonrpc: "2.0", ...body }) + "\n";
      if (Buffer.byteLength(line) + child.stdin.writableLength > MAX_FRAME) {
        void close(error("overflow"));
        return false;
      }
      child.stdin.write(line);
      return true;
    } catch {
      void close(error("invalid"));
      return false;
    }
  }
  function receive(line: Buffer) {
    const obj = parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
    const { id, method, params } = obj;
    if (obj.jsonrpc !== "2.0") throw error("invalid");
    if (typeof method === "string") {
      if (id !== undefined && typeof id !== "string" && typeof id !== "number")
        throw error("invalid");
      if (id === undefined) options.onNotification?.(method, params);
      let replied = false;
      const reply = (presented: boolean) => {
        if (replied || closing) return;
        replied = true;
        write(
          presented
            ? { id, result: {} }
            : { id, error: { code: -32601, message: "Request unavailable." } },
        );
      };
      if (!options.onFrame) {
        if (id !== undefined) reply(false);
      } else if (
        !options.onFrame({
          method,
          params,
          bytes: line.length,
          ...(id !== undefined ? { reply } : {}),
        })
      ) {
        void close(error("overflow"));
      }
      return;
    }
    if (
      typeof id !== "number" ||
      !Number.isSafeInteger(id) ||
      Object.hasOwn(obj, "error") === Object.hasOwn(obj, "result")
    )
      throw error("invalid");
    const callback = pending.get(id);
    if (!callback) return;
    pending.delete(id);
    // RPC errors may contain entire prompts, tool payloads and credentials.
    callback(
      Object.hasOwn(obj, "error") ? Effect.fail(error("rejected")) : Effect.succeed(obj.result),
    );
  }
  let chunks: Buffer[] = [];
  let bytes = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    try {
      for (let start = 0; start < chunk.length;) {
        if (closing) return;
        const lf = chunk.indexOf(10, start);
        const end = lf < 0 ? chunk.length : lf;
        bytes += end - start;
        if (bytes > MAX_FRAME || chunks.length >= 8192) {
          void close(error("overflow"));
          return;
        }
        chunks.push(chunk.subarray(start, end));
        if (lf < 0) return;
        if (bytes) receive(Buffer.concat(chunks, bytes));
        chunks = [];
        bytes = 0;
        start = end + 1;
      }
    } catch {
      void close(error("invalid"));
    }
  });
  const disconnected = () => {
    void close();
  };
  child.on("error", disconnected);
  child.stdin.on("error", disconnected);
  child.stdout.on("error", disconnected);
  child.stdout.on("end", disconnected);
  const request: MuseRequest = (method, params) =>
    Effect.callback<unknown, MuseTransportError>((respond) => {
      if (closing) return respond(Effect.fail(error("closed")));
      if (pending.size >= MAX_REQUESTS) return respond(Effect.fail(error("overflow")));
      const id = ++sequence;
      pending.set(id, respond);
      write({ id, method, params });
      return Effect.sync(() => {
        pending.delete(id);
      });
    }).pipe(
      // Admission and control RPCs only. Long-running turns use notifications
      // and have no wall-clock timeout.
      Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.fail(error("timeout")) }),
    );
  return {
    request,
    write,
    close,
    get closed() {
      return closing;
    },
  };
}

export const openMuseHost = Effect.fn("openMuseHost")(function* (options: MuseHostOptions) {
  const { nativeHome, env } = options;
  if (nativeHome !== undefined) {
    // No fallback to the terminal's login, even if the CLI would otherwise
    // finish initialization. Check the selectors before it can touch state.
    const selectors = musePrivateHomeEnvironment(nativeHome);
    if (
      !isAbsoluteMuseHome(nativeHome) ||
      Object.entries(selectors).some(([key, value]) => env[key] !== value) ||
      Object.keys(env).some(
        (key) =>
          env[key] !== undefined &&
          isMuseAccountOverride(key) &&
          !Object.hasOwn(selectors, key) &&
          key !== "MUSE_NO_AUTO_UPDATE",
      )
    )
      return yield* error("profile");
    yield* Effect.tryPromise({
      try: () => prepareMusePrivateHome(nativeHome),
      catch: () => error("profile"),
    });
  }
  const rpc = yield* Effect.acquireRelease(
    Effect.try({
      try: () => connect(options),
      catch: (cause) => (cause instanceof MuseTransportError ? cause : error("closed")),
    }),
    (connection) => Effect.promise(() => connection.close()),
  );
  const sessionMcp = !options.discovery && options.sessionMcp;
  const hello = yield* rpc.request("initialize", {
    clientInfo: { name: "cafe_code", version: APPLICATION_VERSION },
    capabilities: {
      experimentalApi: true,
      userInputDialogs: !options.discovery,
      ...(sessionMcp ? { requestedCapabilities: ["sessionMcp"] } : {}),
    },
  });
  if (
    !isHello(hello) ||
    (sessionMcp && !hello.grantedCapabilities?.includes("sessionMcp")) ||
    // MSP fingerprints don't attest the CLI's separate file backend.
    // Qualify that selector again before extending private profile support.
    (nativeHome !== undefined && hello.serverInfo.version !== "1.5.1") ||
    !isAbsolute(hello.museHome) ||
    hello.sessionDurability !== (options.discovery ? "ephemeral" : "durable")
  )
    return yield* error("incompatible");
  if (nativeHome !== undefined && hello.museHome !== museDataDirectory(nativeHome))
    return yield* error("profile");
  if (!rpc.write({ method: "initialized" })) return yield* error("closed");
  return {
    request: rpc.request,
    home: hello.museHome,
    version: hello.serverInfo.version,
    get closed() {
      return rpc.closed;
    },
  } satisfies MuseHost;
});
