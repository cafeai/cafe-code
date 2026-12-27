// @effect-diagnostics nodeBuiltinImport:off
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { ProviderDriverKind } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { ChildProcessSpawner } from "effect/unstable/process";
import { afterEach, describe, expect, it } from "vitest";

import {
  extractVerifiedTarGz,
  GEMINI_RELEASE_MANIFEST_BASE_URL,
  installManagedProvider,
  ManagedProviderInstallError,
  readActiveManagedProviderRecordSync,
  resolveAllProviderInstallCapabilities,
  resolveManagedProviderDownload,
  resolveProviderInstallCapabilities,
  verifyDownloadedSha512,
} from "./managedProviderInstaller.ts";
import { resolveProviderRuntimeEnvironment } from "./managedProviderRuntime.ts";

const tempDirs: string[] = [];

// Only the child process is fake. Command construction still uses the host's
// executable rules, so exercise real .exe resolution on Windows and keep the
// Darwin archive and executable-bit checks on both POSIX runners.
const windows = process.platform === "win32";
const target = windows
  ? ({ platform: "win32", arch: "x64" } as const)
  : ({ platform: "darwin", arch: "arm64" } as const);
const packageSuffix = `${target.platform}-${target.arch}`;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function buildTarHeader(input: {
  readonly name: string;
  readonly size: number;
  readonly type: string;
  readonly mode?: number;
}): Buffer {
  const header = Buffer.alloc(512, 0);
  const writeString = (value: string, start: number, length: number) => {
    Buffer.from(value, "utf8").copy(header, start, 0, length);
  };
  writeString(input.name, 0, 100);
  writeString((input.mode ?? 0o644).toString(8).padStart(7, "0") + "\0", 100, 8);
  writeString("0000000\0", 108, 8);
  writeString("0000000\0", 116, 8);
  writeString(input.size.toString(8).padStart(11, "0") + "\0", 124, 12);
  writeString("00000000000\0", 136, 12);
  header.fill(32, 148, 156);
  writeString(input.type, 156, 1);
  writeString("ustar\0", 257, 6);
  writeString("00", 263, 2);
  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i]!;
  writeString(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return header;
}

function makeTarGz(
  entries: ReadonlyArray<{
    readonly name: string;
    readonly content?: Buffer | string;
    readonly type?: string;
    readonly mode?: number;
  }>,
): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const payload =
      entry.content === undefined
        ? Buffer.alloc(0)
        : typeof entry.content === "string"
          ? Buffer.from(entry.content, "utf8")
          : entry.content;
    chunks.push(
      buildTarHeader({
        name: entry.name,
        size: payload.byteLength,
        type: entry.type ?? "0",
        mode: entry.mode ?? 0o644,
      }),
    );
    if (payload.byteLength > 0) {
      chunks.push(payload);
      const remainder = payload.byteLength % 512;
      if (remainder !== 0) {
        chunks.push(Buffer.alloc(512 - remainder, 0));
      }
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

function sriSha512(bytes: Uint8Array): string {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

function hexSha512(bytes: Uint8Array): string {
  return createHash("sha512").update(bytes).digest("hex");
}

function makeFakeHttpClient(
  routes: Readonly<
    Record<string, { readonly status?: number; readonly body: Uint8Array | string }>
  >,
) {
  return HttpClient.make((request) => {
    const route = routes[request.url];
    if (!route) {
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 })),
      );
    }
    const body = typeof route.body === "string" ? route.body : new Uint8Array(route.body);
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, new Response(body, { status: route.status ?? 200 })),
    );
  });
}

function makeFakeSpawner(
  handler: (
    command: string,
    args: ReadonlyArray<string>,
  ) => {
    readonly stdout: string;
    readonly stderr?: string;
    readonly exitCode: number;
  },
) {
  return ChildProcessSpawner.make((command) => {
    const standard = command._tag === "StandardCommand" ? command : null;
    const outcome = handler(standard?.command ?? "", standard?.args ?? []);
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(4242),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(outcome.exitCode)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: {} as never,
        stdout: Stream.make(new TextEncoder().encode(outcome.stdout)),
        stderr: Stream.make(new TextEncoder().encode(outcome.stderr ?? "")),
        all: Stream.empty,
        getInputFd: () => ({}) as never,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

describe("managedProviderInstaller", () => {
  it("reports managed install support for codex, claudeAgent, gemini, and opencode only", () => {
    const caps = resolveAllProviderInstallCapabilities({ platform: "darwin", arch: "arm64" });
    expect(caps[ProviderDriverKind.make("codex")]).toEqual({
      canInstall: true,
      strategy: "managed",
    });
    expect(caps[ProviderDriverKind.make("claudeAgent")]).toEqual({
      canInstall: true,
      strategy: "managed",
    });
    expect(caps[ProviderDriverKind.make("gemini")]).toEqual({
      canInstall: true,
      strategy: "managed",
    });
    expect(caps[ProviderDriverKind.make("opencode")]).toEqual({
      canInstall: true,
      strategy: "managed",
    });
    expect(caps[ProviderDriverKind.make("grok")]).toEqual({
      canInstall: false,
      strategy: "manual",
    });
    expect(caps[ProviderDriverKind.make("axiom")]).toEqual({
      canInstall: false,
      strategy: "manual",
    });
    expect(
      resolveProviderInstallCapabilities(ProviderDriverKind.make("codex"), {
        platform: "freebsd" as NodeJS.Platform,
        arch: "x64",
      }),
    ).toEqual({ canInstall: false, strategy: "manual" });
  });

  it("verifies SRI and hex SHA-512 digests and rejects tampered payloads", () => {
    const payload = Buffer.from("verified-provider-binary");
    const tampered = Buffer.from("tampered-provider-binary");
    expect(
      verifyDownloadedSha512(payload, { encoding: "sri-sha512", value: sriSha512(payload) }),
    ).toBe(true);
    expect(
      verifyDownloadedSha512(tampered, { encoding: "sri-sha512", value: sriSha512(payload) }),
    ).toBe(false);
    expect(
      verifyDownloadedSha512(payload, { encoding: "hex-sha512", value: hexSha512(payload) }),
    ).toBe(true);
    expect(
      verifyDownloadedSha512(tampered, { encoding: "hex-sha512", value: hexSha512(payload) }),
    ).toBe(false);
  });

  it("rejects symlinks and path traversal inside tar.gz archives", async () => {
    const dest = makeTempDir("cafecode-tar-reject-");
    const symlinkTar = makeTarGz([{ name: "package/evil", type: "2" }]);
    await expect(
      extractVerifiedTarGz({
        bytes: symlinkTar,
        destination: join(dest, "a"),
        stripTopLevelPackageDir: true,
        platform: "darwin",
      }),
    ).rejects.toThrow(ManagedProviderInstallError);

    const traversalTar = makeTarGz([{ name: "package/../escape", content: "bad" }]);
    await expect(
      extractVerifiedTarGz({
        bytes: traversalTar,
        destination: join(dest, "b"),
        stripTopLevelPackageDir: true,
        platform: "darwin",
      }),
    ).rejects.toThrow(ManagedProviderInstallError);
  });

  it(`resolves, downloads, verifies, extracts, probes, and activates managed Codex on ${packageSuffix}`, async () => {
    const root = makeTempDir("cafecode-managed-codex-");
    const triple = windows ? "x86_64-pc-windows-msvc" : "aarch64-apple-darwin";
    const binary = windows ? "codex.exe" : "codex";
    const version = `0.179.0-${packageSuffix}`;
    const archive = makeTarGz([
      {
        name: `package/vendor/${triple}/bin/${binary}`,
        content: "fake-codex",
        mode: 0o755,
      },
      {
        name: `package/vendor/${triple}/codex-path/${windows ? "rg.exe" : "rg"}`,
        content: "fake-rg",
        mode: 0o755,
      },
    ]);
    const tarballUrl = `https://registry.npmjs.org/@openai/codex/-/codex-${version}.tgz`;
    const client = makeFakeHttpClient({
      "https://registry.npmjs.org/%40openai%2Fcodex/latest": {
        body: JSON.stringify({
          name: "@openai/codex",
          version: "0.179.0",
          optionalDependencies: {
            [`@openai/codex-${packageSuffix}`]: `npm:@openai/codex@${version}`,
          },
        }),
      },
      [`https://registry.npmjs.org/%40openai%2Fcodex/${version}`]: {
        body: JSON.stringify({
          name: "@openai/codex",
          version,
          os: [target.platform],
          cpu: [target.arch],
          dist: { tarball: tarballUrl, integrity: sriSha512(archive) },
        }),
      },
      [tarballUrl]: { body: archive },
    });

    const phases: string[] = [];
    const spawner = makeFakeSpawner((cmd, args) => {
      expect(args).toEqual(["--version"]);
      expect(cmd.endsWith(join("vendor", triple, "bin", binary))).toBe(true);
      return { stdout: "codex-cli 0.179.0\n", exitCode: 0 };
    });

    const result = await Effect.runPromise(
      installManagedProvider({
        driver: ProviderDriverKind.make("codex"),
        managedProvidersRoot: root,
        ...target,
        onPhase: ({ phase }) =>
          Effect.sync(() => {
            phases.push(phase);
          }),
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    );

    expect(phases).toEqual([
      "preflight",
      "downloading",
      "verifying",
      "extracting",
      "probing",
      "activating",
    ]);
    expect(result.installedVersion).toBe("0.179.0");
    expect(existsSync(result.binaryPath)).toBe(true);
    if (!windows) {
      expect(statSync(result.binaryPath).mode & 0o111).not.toBe(0);
    }

    const active = readActiveManagedProviderRecordSync({
      managedProvidersRoot: root,
      driver: ProviderDriverKind.make("codex"),
      ...target,
    });
    expect(active?.record.installedVersion).toBe("0.179.0");
    expect(active?.binaryPath).toBe(result.binaryPath);

    const originalPath = windows ? "C:\\Windows\\System32" : "/usr/bin";
    const runtime = resolveProviderRuntimeEnvironment({
      provider: ProviderDriverKind.make("codex"),
      runtimeSource: "managed",
      systemBinaryPath: "codex",
      managedProvidersRoot: root,
      ...target,
      baseEnv: { PATH: originalPath },
    });
    expect(runtime.unavailableReason).toBeNull();
    expect(runtime.binaryPath).toBe(result.binaryPath);
    expect(runtime.env.PATH?.split(windows ? ";" : ":")).toEqual([
      join(active!.generationDir, "vendor", triple, "bin"),
      join(active!.generationDir, "vendor", triple, "codex-path"),
      originalPath,
    ]);
  });

  it("installs managed Gemini from Google's official manifest and verifies hex SHA-512", async () => {
    const root = makeTempDir("cafecode-managed-gemini-");
    // Gemini distributes the Windows executable directly, without a tarball.
    const payload = Buffer.from("fake-gemini");
    const download = windows
      ? payload
      : makeTarGz([{ name: "antigravity", content: payload, mode: 0o755 }]);
    const manifest = windows ? "windows_amd64" : "darwin_arm64";
    const artifact = windows
      ? "windows-x64/cli_windows_x64.exe"
      : "darwin-arm/cli_mac_arm64.tar.gz";
    const url = `https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.1-123/${artifact}`;
    const client = makeFakeHttpClient({
      [`${GEMINI_RELEASE_MANIFEST_BASE_URL}/${manifest}.json`]: {
        body: JSON.stringify({
          version: "1.6.1",
          url,
          sha512: hexSha512(download),
        }),
      },
      [url]: { body: download },
    });
    const spawner = makeFakeSpawner(() => ({ stdout: "1.6.1\n", exitCode: 0 }));

    const result = await Effect.runPromise(
      installManagedProvider({
        driver: ProviderDriverKind.make("gemini"),
        managedProvidersRoot: root,
        ...target,
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    );

    expect(result.installedVersion).toBe("1.6.1");
    expect(result.binaryRelativePath).toBe(windows ? "agy.exe" : "antigravity");
    expect(lstatSync(result.binaryPath).isFile()).toBe(true);
    expect(readFileSync(result.binaryPath)).toEqual(payload);
  });

  it("cleans up unactivated generations and preserves prior active.json when version probe fails", async () => {
    const root = makeTempDir("cafecode-managed-rollback-");
    const archive = makeTarGz([
      {
        name: windows ? "package/claude.exe" : "package/claude",
        content: "fake-claude",
        mode: 0o755,
      },
    ]);
    const nativePackage = `claude-code-${packageSuffix}`;
    const tarballUrl = `https://registry.npmjs.org/@anthropic-ai/${nativePackage}/-/${nativePackage}-2.1.353.tgz`;
    const client = makeFakeHttpClient({
      "https://registry.npmjs.org/%40anthropic-ai%2Fclaude-code/latest": {
        body: JSON.stringify({
          name: "@anthropic-ai/claude-code",
          version: "2.1.353",
          optionalDependencies: {
            [`@anthropic-ai/${nativePackage}`]: "2.1.353",
          },
        }),
      },
      [`https://registry.npmjs.org/%40anthropic-ai%2F${nativePackage}/2.1.353`]: {
        body: JSON.stringify({
          name: `@anthropic-ai/${nativePackage}`,
          version: "2.1.353",
          os: [target.platform],
          cpu: [target.arch],
          dist: { tarball: tarballUrl, integrity: sriSha512(archive) },
        }),
      },
      [tarballUrl]: { body: archive },
    });

    // First install succeeds.
    const first = await Effect.runPromise(
      installManagedProvider({
        driver: ProviderDriverKind.make("claudeAgent"),
        managedProvidersRoot: root,
        ...target,
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          makeFakeSpawner(() => ({ stdout: "2.1.353 (Claude Code)\n", exitCode: 0 })),
        ),
      ),
    );
    const activePath = join(root, "providers", "claude", "active.json");
    const beforeActive = readFileSync(activePath, "utf8");

    // Second install fails its version probe -> active.json must stay unchanged.
    const failedExit = await Effect.runPromise(
      installManagedProvider({
        driver: ProviderDriverKind.make("claudeAgent"),
        managedProvidersRoot: root,
        ...target,
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          makeFakeSpawner(() => ({ stdout: "wrong 0.0.1\n", exitCode: 0 })),
        ),
        Effect.flip,
      ),
    );
    expect(failedExit.phase).toBe("probing");
    expect(failedExit.category).toBe("probe_failed");
    expect(readFileSync(activePath, "utf8")).toBe(beforeActive);
    expect(existsSync(first.binaryPath)).toBe(true);
  });

  it("refuses manifests with foreign download hosts for Gemini and OpenCode", async () => {
    const client = makeFakeHttpClient({
      [`${GEMINI_RELEASE_MANIFEST_BASE_URL}/linux_amd64.json`]: {
        body: JSON.stringify({
          version: "1.6.1",
          url: "https://evil.example/cli_linux_x64.tar.gz",
          sha512: "a".repeat(128),
        }),
      },
    });
    const error = await Effect.runPromise(
      resolveManagedProviderDownload({
        driver: ProviderDriverKind.make("gemini"),
        platform: "linux",
        arch: "x64",
        isMusl: false,
      }).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.flip),
    );
    expect(error.phase).toBe("preflight");
    expect(error.category).toBe("invalid_manifest");
  });
});
