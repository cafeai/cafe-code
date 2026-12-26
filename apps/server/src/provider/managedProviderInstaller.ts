// Cross-platform Cafe-managed provider installer.
// Downloads, cryptographically verifies (SHA-512), extracts without executing
// package scripts or trusting symlinks, probes `--version`, and atomically
// activates an immutable per-provider generation under `<managedRoot>/providers/<slug>/`.
// @effect-diagnostics nodeBuiltinImport:off
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";

import {
  ProviderDriverKind,
  type ServerProviderInstallCapabilities,
  type ServerProviderInstallDiagnostics,
  type ServerProviderInstallPhase,
} from "@cafecode/contracts";
import { compareSemverVersions, parseSemver } from "@cafecode/shared/semver";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest } from "effect/unstable/http";
import { ChildProcessSpawner } from "effect/unstable/process";

import { collectUint8StreamText } from "../stream/collectUint8StreamText.ts";
import { parseGenericCliVersion } from "./providerSnapshot.ts";
import { makeWindowsSafeCommand } from "./windowsCommand.ts";

export const MANAGED_PROVIDER_DRIVERS = [
  ProviderDriverKind.make("codex"),
  ProviderDriverKind.make("claudeAgent"),
  ProviderDriverKind.make("gemini"),
  ProviderDriverKind.make("opencode"),
] as const;

export type ManagedProviderDriverSlug = "codex" | "claude" | "gemini" | "opencode";

export const GEMINI_RELEASE_MANIFEST_BASE_URL =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const GEMINI_ARCHIVE_URL_PREFIX =
  "https://storage.googleapis.com/antigravity-public/antigravity-cli/";
const NPM_REGISTRY_BASE_URL = "https://registry.npmjs.org";

export const MANAGED_INSTALL_MANIFEST_TIMEOUT_MS = 10_000;
export const MANAGED_INSTALL_DOWNLOAD_TIMEOUT_MS = 4 * 60_000;
export const MANAGED_INSTALL_PROBE_TIMEOUT_MS = 30_000;
export const MANAGED_INSTALL_MANIFEST_MAX_BYTES = 256 * 1024;
export const MANAGED_INSTALL_ARCHIVE_MAX_BYTES = 260 * 1024 * 1024;
export const MANAGED_INSTALL_EXPANDED_MAX_BYTES = 640 * 1024 * 1024;
const MANAGED_INSTALL_MAX_TAR_ENTRIES = 20_000;
const MANAGED_INSTALL_PROBE_OUTPUT_MAX_BYTES = 8_192;

const STRICT_STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA512_SRI_PATTERN = /^sha512-([A-Za-z0-9+/]{86}==)$/;
const SHA512_HEX_PATTERN = /^[a-f0-9]{128}$/;
const GENERATION_ID_PATTERN = /^[a-f0-9]{32}$/;

const SUPPORTED_PLATFORMS = new Set<NodeJS.Platform>(["darwin", "linux", "win32"]);
const SUPPORTED_ARCHES = new Set<string>(["x64", "arm64"]);

export type ManagedProviderInstallFailureCategory = ServerProviderInstallDiagnostics["category"];

export class ManagedProviderInstallError extends Data.TaggedError("ManagedProviderInstallError")<{
  readonly phase: ServerProviderInstallPhase;
  readonly category: ManagedProviderInstallFailureCategory;
}> {
  override get message(): string {
    switch (this.category) {
      case "unsupported_provider":
        return "Cafe Code cannot install this provider automatically. Follow its install guide instead.";
      case "unsupported_platform":
        return "Automatic installation is not available for this operating system or CPU architecture.";
      case "registry_unavailable":
        return "Could not reach the official provider release server. Check your connection and try again.";
      case "invalid_manifest":
        return "Could not verify the official release metadata for this provider. Try again later.";
      case "native_package_unavailable":
        return "The latest release is not published for this platform yet. Try again later.";
      case "download_failed":
        return "Failed to download the provider package. Check your connection and try again.";
      case "integrity_failed":
        return "The downloaded provider package failed integrity verification.";
      case "extraction_failed":
        return "Could not unpack the downloaded provider package safely.";
      case "probe_failed":
        return "The installed provider did not pass its startup version check.";
      case "activation_failed":
        return "Could not activate the installed provider runtime.";
      case "interrupted":
        return "Provider installation was cancelled before completion.";
      case "unexpected_failure":
        return "Provider installation failed before completion.";
    }
  }
}

export interface ManagedProviderActiveRecord {
  readonly version: 1;
  readonly driver: string;
  readonly generation: string;
  readonly installedVersion: string;
  readonly binaryRelativePath: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly installedAt: string;
}

export interface ResolvedManagedProviderDownload {
  readonly driver: ProviderDriverKind;
  readonly slug: ManagedProviderDriverSlug;
  readonly version: string;
  readonly url: string;
  readonly digest:
    | { readonly encoding: "sri-sha512"; readonly value: string }
    | { readonly encoding: "hex-sha512"; readonly value: string };
  readonly format: "npm-tgz" | "raw-tgz" | "binary";
  readonly binaryRelativePath: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
}

export interface ManagedProviderInstallResult {
  readonly driver: ProviderDriverKind;
  readonly slug: ManagedProviderDriverSlug;
  readonly generation: string;
  readonly installedVersion: string;
  readonly binaryPath: string;
  readonly binaryRelativePath: string;
}

export interface ManagedProviderInstallOptions {
  readonly driver: ProviderDriverKind;
  readonly managedProvidersRoot: string;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly isMusl?: boolean | undefined;
  readonly onPhase?: (input: {
    readonly phase: ServerProviderInstallPhase;
    readonly targetVersion?: string | undefined;
  }) => Effect.Effect<void>;
}

export type GeminiManifestPlatform =
  | "darwin_arm64"
  | "darwin_amd64"
  | "linux_amd64"
  | "linux_arm64"
  | "linux_amd64_musl"
  | "linux_arm64_musl"
  | "windows_amd64"
  | "windows_arm64";

export function managedSlugForDriver(driver: ProviderDriverKind): ManagedProviderDriverSlug | null {
  switch (String(driver)) {
    case "codex":
      return "codex";
    case "claudeAgent":
      return "claude";
    case "gemini":
      return "gemini";
    case "opencode":
      return "opencode";
    default:
      return null;
  }
}

export function detectLinuxMusl(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): boolean {
  if (platform !== "linux") return false;
  const loader = arch === "arm64" ? "/lib/libc.musl-aarch64.so.1" : "/lib/libc.musl-x86_64.so.1";
  try {
    return existsSync(loader);
  } catch {
    return false;
  }
}

export function resolveGeminiManifestPlatform(options?: {
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly isMusl?: boolean | undefined;
}): GeminiManifestPlatform | null {
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  if (platform === "darwin") {
    if (arch === "arm64") return "darwin_arm64";
    if (arch === "x64") return "darwin_amd64";
    return null;
  }
  if (platform === "win32") {
    if (arch === "x64") return "windows_amd64";
    if (arch === "arm64") return "windows_arm64";
    return null;
  }
  if (platform === "linux") {
    const musl = options?.isMusl ?? detectLinuxMusl(platform, arch);
    if (arch === "x64") return musl ? "linux_amd64_musl" : "linux_amd64";
    if (arch === "arm64") return musl ? "linux_arm64_musl" : "linux_arm64";
    return null;
  }
  return null;
}

export function resolveProviderInstallCapabilities(
  driver: ProviderDriverKind,
  options?: {
    readonly platform?: NodeJS.Platform | undefined;
    readonly arch?: string | undefined;
  },
): ServerProviderInstallCapabilities {
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  const supported =
    managedSlugForDriver(driver) !== null &&
    SUPPORTED_PLATFORMS.has(platform) &&
    SUPPORTED_ARCHES.has(arch);
  return supported
    ? { canInstall: true, strategy: "managed" }
    : { canInstall: false, strategy: "manual" };
}

export function resolveAllProviderInstallCapabilities(options?: {
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
}): Record<ProviderDriverKind, ServerProviderInstallCapabilities> {
  const drivers = [
    ProviderDriverKind.make("codex"),
    ProviderDriverKind.make("claudeAgent"),
    ProviderDriverKind.make("gemini"),
    ProviderDriverKind.make("grok"),
    ProviderDriverKind.make("opencode"),
    ProviderDriverKind.make("axiom"),
  ] as const;
  return Object.fromEntries(
    drivers.map((driver) => [driver, resolveProviderInstallCapabilities(driver, options)] as const),
  ) as Record<ProviderDriverKind, ServerProviderInstallCapabilities>;
}

const NpmDistribution = Schema.Struct({
  tarball: Schema.String,
  integrity: Schema.String,
});

const NpmWrapperManifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  optionalDependencies: Schema.Record(Schema.String, Schema.String),
});

const NpmNativeManifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  os: Schema.optional(Schema.Array(Schema.String)),
  cpu: Schema.optional(Schema.Array(Schema.String)),
  dist: NpmDistribution,
});

const GeminiManifestSchema = Schema.Struct({
  version: Schema.String,
  url: Schema.String,
  sha512: Schema.String,
});

const decodeJsonString = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeNpmWrapperManifest = Schema.decodeUnknownEffect(NpmWrapperManifest);
const decodeNpmNativeManifest = Schema.decodeUnknownEffect(NpmNativeManifest);
const decodeGeminiManifest = Schema.decodeUnknownEffect(GeminiManifestSchema);

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return /\s/u.test(value);
}

function failInstall(
  phase: ServerProviderInstallPhase,
  category: ManagedProviderInstallFailureCategory,
): ManagedProviderInstallError {
  return new ManagedProviderInstallError({ phase, category });
}

function codexTargetTriple(platform: NodeJS.Platform, arch: string): string | null {
  if (platform === "darwin" && arch === "arm64") return "aarch64-apple-darwin";
  if (platform === "darwin" && arch === "x64") return "x86_64-apple-darwin";
  if (platform === "linux" && arch === "x64") return "x86_64-unknown-linux-musl";
  if (platform === "linux" && arch === "arm64") return "aarch64-unknown-linux-musl";
  if (platform === "win32" && arch === "x64") return "x86_64-pc-windows-msvc";
  if (platform === "win32" && arch === "arm64") return "aarch64-pc-windows-msvc";
  return null;
}

const readBoundedResponseBytes = Effect.fn("ManagedProviderInstaller.readBoundedResponseBytes")(
  function* (input: {
    readonly client: HttpClient.HttpClient;
    readonly url: string;
    readonly accept?: string | undefined;
    readonly maxBytes: number;
    readonly timeoutMs: number;
    readonly phase: ServerProviderInstallPhase;
    readonly unavailableCategory: ManagedProviderInstallFailureCategory;
    readonly notFoundCategory?: ManagedProviderInstallFailureCategory | undefined;
    readonly overflowCategory: ManagedProviderInstallFailureCategory;
  }) {
    const request = input.accept
      ? HttpClientRequest.get(input.url).pipe(HttpClientRequest.setHeader("accept", input.accept))
      : HttpClientRequest.get(input.url);

    const fetchBytes = Effect.gen(function* () {
      const response = yield* input.client
        .execute(request)
        .pipe(Effect.mapError(() => failInstall(input.phase, input.unavailableCategory)));
      if (response.status !== 200) {
        return yield* failInstall(
          input.phase,
          response.status === 404 && input.notFoundCategory
            ? input.notFoundCategory
            : input.unavailableCategory,
        );
      }

      const collected = yield* response.stream.pipe(
        Stream.runFoldEffect(
          () => ({ bytes: 0, chunks: [] as Uint8Array[] }),
          (state, chunk) => {
            if (chunk.byteLength > input.maxBytes - state.bytes) {
              return Effect.fail(failInstall(input.phase, input.overflowCategory));
            }
            state.bytes += chunk.byteLength;
            state.chunks.push(chunk);
            return Effect.succeed(state);
          },
        ),
        Effect.mapError((error) =>
          error instanceof ManagedProviderInstallError
            ? error
            : failInstall(input.phase, input.unavailableCategory),
        ),
      );
      return Buffer.concat(collected.chunks);
    });

    return yield* fetchBytes.pipe(
      Effect.timeoutOption(Duration.millis(input.timeoutMs)),
      Effect.flatMap(
        Option.match({
          onSome: Effect.succeed,
          onNone: () => Effect.fail(failInstall(input.phase, input.unavailableCategory)),
        }),
      ),
    );
  },
);

const readBoundedJson = Effect.fn("ManagedProviderInstaller.readBoundedJson")(function* (input: {
  readonly client: HttpClient.HttpClient;
  readonly url: string;
  readonly notFoundCategory?: ManagedProviderInstallFailureCategory | undefined;
}) {
  const bytes = yield* readBoundedResponseBytes({
    client: input.client,
    url: input.url,
    accept: "application/json",
    maxBytes: MANAGED_INSTALL_MANIFEST_MAX_BYTES,
    timeoutMs: MANAGED_INSTALL_MANIFEST_TIMEOUT_MS,
    phase: "preflight",
    unavailableCategory: "registry_unavailable",
    notFoundCategory: input.notFoundCategory,
    overflowCategory: "invalid_manifest",
  });
  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => failInstall("preflight", "invalid_manifest"),
  });
  return yield* decodeJsonString(text).pipe(
    Effect.mapError(() => failInstall("preflight", "invalid_manifest")),
  );
});

function hasExpectedNpmOsCpu(
  manifest: typeof NpmNativeManifest.Type,
  platform: NodeJS.Platform,
  arch: string,
): boolean {
  if (manifest.os && !manifest.os.includes(platform)) return false;
  if (manifest.cpu && !manifest.cpu.includes(arch)) return false;
  return true;
}

export const fetchGeminiLatestManifestVersion = Effect.fn(
  "ManagedProviderInstaller.fetchGeminiLatestManifestVersion",
)(function* (options?: {
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly isMusl?: boolean | undefined;
}): Effect.fn.Return<string | null, never, HttpClient.HttpClient> {
  const manifestPlatform = resolveGeminiManifestPlatform(options);
  if (!manifestPlatform) return null;
  const client = yield* HttpClient.HttpClient;
  return yield* readBoundedJson({
    client,
    url: `${GEMINI_RELEASE_MANIFEST_BASE_URL}/${manifestPlatform}.json`,
  }).pipe(
    Effect.flatMap(decodeGeminiManifest),
    Effect.map((manifest) =>
      STRICT_STABLE_VERSION.test(manifest.version.trim()) ? manifest.version.trim() : null,
    ),
    Effect.catch(() => Effect.succeed(null)),
  );
});

export const resolveManagedProviderDownload = Effect.fn("ManagedProviderInstaller.resolveDownload")(
  function* (input: {
    readonly driver: ProviderDriverKind;
    readonly platform?: NodeJS.Platform | undefined;
    readonly arch?: string | undefined;
    readonly isMusl?: boolean | undefined;
  }): Effect.fn.Return<
    ResolvedManagedProviderDownload,
    ManagedProviderInstallError,
    HttpClient.HttpClient
  > {
    const slug = managedSlugForDriver(input.driver);
    if (!slug) {
      return yield* failInstall("preflight", "unsupported_provider");
    }
    const platform = input.platform ?? process.platform;
    const arch = input.arch ?? process.arch;
    if (!SUPPORTED_PLATFORMS.has(platform) || !SUPPORTED_ARCHES.has(arch)) {
      return yield* failInstall("preflight", "unsupported_platform");
    }
    const isMusl = input.isMusl ?? detectLinuxMusl(platform, arch);
    const client = yield* HttpClient.HttpClient;

    if (slug === "codex") {
      const triple = codexTargetTriple(platform, arch);
      if (!triple) {
        return yield* failInstall("preflight", "unsupported_platform");
      }
      const wrapper = yield* readBoundedJson({
        client,
        url: `${NPM_REGISTRY_BASE_URL}/${encodeURIComponent("@openai/codex")}/latest`,
      }).pipe(
        Effect.flatMap(decodeNpmWrapperManifest),
        Effect.mapError((error) =>
          error instanceof ManagedProviderInstallError
            ? error
            : failInstall("preflight", "invalid_manifest"),
        ),
      );
      if (
        wrapper.name !== "@openai/codex" ||
        wrapper.version.length > 64 ||
        !STRICT_STABLE_VERSION.test(wrapper.version)
      ) {
        return yield* failInstall("preflight", "invalid_manifest");
      }
      const nativeVersion = `${wrapper.version}-${platform}-${arch}`;
      const nativeAlias = `@openai/codex-${platform}-${arch}`;
      if (wrapper.optionalDependencies[nativeAlias] !== `npm:@openai/codex@${nativeVersion}`) {
        return yield* failInstall("preflight", "native_package_unavailable");
      }
      const nativeManifest = yield* readBoundedJson({
        client,
        url: `${NPM_REGISTRY_BASE_URL}/${encodeURIComponent("@openai/codex")}/${encodeURIComponent(nativeVersion)}`,
        notFoundCategory: "native_package_unavailable",
      }).pipe(
        Effect.flatMap(decodeNpmNativeManifest),
        Effect.mapError((error) =>
          error instanceof ManagedProviderInstallError
            ? error
            : failInstall("preflight", "invalid_manifest"),
        ),
      );
      const expectedTarball = `${NPM_REGISTRY_BASE_URL}/@openai/codex/-/codex-${nativeVersion}.tgz`;
      if (
        nativeManifest.name !== "@openai/codex" ||
        nativeManifest.version !== nativeVersion ||
        !hasExpectedNpmOsCpu(nativeManifest, platform, arch) ||
        nativeManifest.dist.tarball !== expectedTarball ||
        !SHA512_SRI_PATTERN.test(nativeManifest.dist.integrity)
      ) {
        return yield* failInstall("preflight", "invalid_manifest");
      }
      return {
        driver: input.driver,
        slug,
        version: wrapper.version,
        url: expectedTarball,
        digest: { encoding: "sri-sha512", value: nativeManifest.dist.integrity },
        format: "npm-tgz",
        binaryRelativePath: `vendor/${triple}/bin/${platform === "win32" ? "codex.exe" : "codex"}`,
        platform,
        arch,
      };
    }

    if (slug === "claude") {
      const wrapper = yield* readBoundedJson({
        client,
        url: `${NPM_REGISTRY_BASE_URL}/${encodeURIComponent("@anthropic-ai/claude-code")}/latest`,
      }).pipe(
        Effect.flatMap(decodeNpmWrapperManifest),
        Effect.mapError((error) =>
          error instanceof ManagedProviderInstallError
            ? error
            : failInstall("preflight", "invalid_manifest"),
        ),
      );
      if (
        wrapper.name !== "@anthropic-ai/claude-code" ||
        wrapper.version.length > 64 ||
        !STRICT_STABLE_VERSION.test(wrapper.version)
      ) {
        return yield* failInstall("preflight", "invalid_manifest");
      }
      const suffix =
        platform === "linux" && isMusl ? `${platform}-${arch}-musl` : `${platform}-${arch}`;
      const nativeUnscoped = `claude-code-${suffix}`;
      const nativePackage = `@anthropic-ai/${nativeUnscoped}`;
      if (wrapper.optionalDependencies[nativePackage] !== wrapper.version) {
        return yield* failInstall("preflight", "native_package_unavailable");
      }
      const nativeManifest = yield* readBoundedJson({
        client,
        url: `${NPM_REGISTRY_BASE_URL}/${encodeURIComponent(nativePackage)}/${encodeURIComponent(wrapper.version)}`,
        notFoundCategory: "native_package_unavailable",
      }).pipe(
        Effect.flatMap(decodeNpmNativeManifest),
        Effect.mapError((error) =>
          error instanceof ManagedProviderInstallError
            ? error
            : failInstall("preflight", "invalid_manifest"),
        ),
      );
      const expectedTarball = `${NPM_REGISTRY_BASE_URL}/${nativePackage}/-/${nativeUnscoped}-${wrapper.version}.tgz`;
      if (
        nativeManifest.name !== nativePackage ||
        nativeManifest.version !== wrapper.version ||
        !hasExpectedNpmOsCpu(nativeManifest, platform, arch) ||
        nativeManifest.dist.tarball !== expectedTarball ||
        !SHA512_SRI_PATTERN.test(nativeManifest.dist.integrity)
      ) {
        return yield* failInstall("preflight", "invalid_manifest");
      }
      return {
        driver: input.driver,
        slug,
        version: wrapper.version,
        url: expectedTarball,
        digest: { encoding: "sri-sha512", value: nativeManifest.dist.integrity },
        format: "npm-tgz",
        binaryRelativePath: platform === "win32" ? "claude.exe" : "claude",
        platform,
        arch,
      };
    }

    if (slug === "opencode") {
      const wrapper = yield* readBoundedJson({
        client,
        url: `${NPM_REGISTRY_BASE_URL}/opencode-ai/latest`,
      }).pipe(
        Effect.flatMap(decodeNpmWrapperManifest),
        Effect.mapError((error) =>
          error instanceof ManagedProviderInstallError
            ? error
            : failInstall("preflight", "invalid_manifest"),
        ),
      );
      if (
        wrapper.name !== "opencode-ai" ||
        wrapper.version.length > 64 ||
        !STRICT_STABLE_VERSION.test(wrapper.version)
      ) {
        return yield* failInstall("preflight", "invalid_manifest");
      }
      const osAlias = platform === "win32" ? "windows" : platform;
      const suffix =
        platform === "linux" && isMusl ? `${osAlias}-${arch}-musl` : `${osAlias}-${arch}`;
      const nativePackage = `opencode-${suffix}`;
      if (wrapper.optionalDependencies[nativePackage] !== wrapper.version) {
        return yield* failInstall("preflight", "native_package_unavailable");
      }
      const nativeManifest = yield* readBoundedJson({
        client,
        url: `${NPM_REGISTRY_BASE_URL}/${encodeURIComponent(nativePackage)}/${encodeURIComponent(wrapper.version)}`,
        notFoundCategory: "native_package_unavailable",
      }).pipe(
        Effect.flatMap(decodeNpmNativeManifest),
        Effect.mapError((error) =>
          error instanceof ManagedProviderInstallError
            ? error
            : failInstall("preflight", "invalid_manifest"),
        ),
      );
      const expectedTarball = `${NPM_REGISTRY_BASE_URL}/${nativePackage}/-/${nativePackage}-${wrapper.version}.tgz`;
      if (
        nativeManifest.name !== nativePackage ||
        nativeManifest.version !== wrapper.version ||
        !hasExpectedNpmOsCpu(nativeManifest, platform, arch) ||
        nativeManifest.dist.tarball !== expectedTarball ||
        !SHA512_SRI_PATTERN.test(nativeManifest.dist.integrity)
      ) {
        return yield* failInstall("preflight", "invalid_manifest");
      }
      return {
        driver: input.driver,
        slug,
        version: wrapper.version,
        url: expectedTarball,
        digest: { encoding: "sri-sha512", value: nativeManifest.dist.integrity },
        format: "npm-tgz",
        binaryRelativePath: platform === "win32" ? "bin/opencode.exe" : "bin/opencode",
        platform,
        arch,
      };
    }

    // Gemini (Antigravity CLI) official release manifest.
    const manifestPlatform = resolveGeminiManifestPlatform({ platform, arch, isMusl });
    if (!manifestPlatform) {
      return yield* failInstall("preflight", "unsupported_platform");
    }
    const geminiManifest = yield* readBoundedJson({
      client,
      url: `${GEMINI_RELEASE_MANIFEST_BASE_URL}/${manifestPlatform}.json`,
      notFoundCategory: "native_package_unavailable",
    }).pipe(
      Effect.flatMap(decodeGeminiManifest),
      Effect.mapError((error) =>
        error instanceof ManagedProviderInstallError
          ? error
          : failInstall("preflight", "invalid_manifest"),
      ),
    );
    const version = geminiManifest.version.trim();
    const url = geminiManifest.url.trim();
    const sha512 = geminiManifest.sha512.trim().toLowerCase();
    if (
      version.length > 64 ||
      !STRICT_STABLE_VERSION.test(version) ||
      !url.startsWith(GEMINI_ARCHIVE_URL_PREFIX) ||
      url.includes("..") ||
      hasControlOrWhitespace(url) ||
      !SHA512_HEX_PATTERN.test(sha512)
    ) {
      return yield* failInstall("preflight", "invalid_manifest");
    }
    const isWindows = platform === "win32";
    if (isWindows ? !url.endsWith(".exe") : !url.endsWith(".tar.gz")) {
      return yield* failInstall("preflight", "invalid_manifest");
    }
    return {
      driver: input.driver,
      slug: "gemini",
      version,
      url,
      digest: { encoding: "hex-sha512", value: sha512 },
      format: isWindows ? "binary" : "raw-tgz",
      binaryRelativePath: isWindows ? "agy.exe" : "antigravity",
      platform,
      arch,
    };
  },
);

export function verifyDownloadedSha512(
  bytes: Uint8Array,
  digest: ResolvedManagedProviderDownload["digest"],
): boolean {
  const actual = createHash("sha512").update(bytes).digest();
  if (digest.encoding === "sri-sha512") {
    const match = SHA512_SRI_PATTERN.exec(digest.value);
    if (!match?.[1]) return false;
    const expected = Buffer.from(match[1], "base64");
    return expected.length === actual.length && timingSafeEqual(actual, expected);
  }
  if (!SHA512_HEX_PATTERN.test(digest.value)) return false;
  const expected = Buffer.from(digest.value, "hex");
  return expected.length === actual.length && timingSafeEqual(actual, expected);
}

async function ensureNoSymlinkDirectory(directory: string, boundaryRoot?: string): Promise<void> {
  const resolved = path.resolve(directory);
  const resolvedBoundary = boundaryRoot ? path.resolve(boundaryRoot) : null;
  if (resolvedBoundary) {
    // Reject a symlink at the boundary leaf itself, while allowing OS-level
    // root aliases above it (for example macOS `/var -> /private/var`).
    try {
      const boundaryStat = await fs.lstat(resolvedBoundary);
      if (!boundaryStat.isDirectory() || boundaryStat.isSymbolicLink()) {
        throw failInstall("extracting", "extraction_failed");
      }
    } catch (error) {
      if (error instanceof ManagedProviderInstallError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw failInstall("extracting", "extraction_failed");
      }
      await fs.mkdir(resolvedBoundary, { recursive: true });
      const created = await fs.lstat(resolvedBoundary);
      if (!created.isDirectory() || created.isSymbolicLink()) {
        throw failInstall("extracting", "extraction_failed");
      }
    }
    const rel = path.relative(resolvedBoundary, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw failInstall("extracting", "extraction_failed");
    }
    let cursor = resolvedBoundary;
    for (const segment of rel.split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, segment);
      try {
        const entry = await fs.lstat(cursor);
        if (!entry.isDirectory() || entry.isSymbolicLink()) {
          throw failInstall("extracting", "extraction_failed");
        }
      } catch (error) {
        if (error instanceof ManagedProviderInstallError) throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw failInstall("extracting", "extraction_failed");
        }
        await fs.mkdir(cursor);
        const created = await fs.lstat(cursor);
        if (!created.isDirectory() || created.isSymbolicLink()) {
          throw failInstall("extracting", "extraction_failed");
        }
      }
    }
    return;
  }

  await fs.mkdir(resolved, { recursive: true });
  const finalEntry = await fs.lstat(resolved);
  if (!finalEntry.isDirectory() || finalEntry.isSymbolicLink()) {
    throw failInstall("extracting", "extraction_failed");
  }
}

export function isValidManagedBinaryRelativePath(relativePath: string): boolean {
  if (
    relativePath.length === 0 ||
    relativePath.length > 512 ||
    relativePath.startsWith("/") ||
    relativePath.includes("\\") ||
    // oxlint-disable-next-line no-control-regex -- Refuse control bytes in stored paths.
    /[\x00-\x1f\x7f]/u.test(relativePath)
  ) {
    return false;
  }
  const parts = relativePath.split("/");
  return parts.every(
    (part) =>
      part.length > 0 &&
      part !== "." &&
      part !== ".." &&
      !/[\\:]/u.test(part) &&
      !/[. ]$/u.test(part) &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part),
  );
}

/**
 * Pure-JS strict tar.gz extractor. Verifies every USTAR header checksum,
 * refuses symlinks/hardlinks/devices/traversal/reserved Windows names,
 * bounds decompressed size, and preserves POSIX execute mode bits.
 */
export async function extractVerifiedTarGz(input: {
  readonly bytes: Uint8Array;
  readonly destination: string;
  readonly stripTopLevelPackageDir: boolean;
  readonly platform: NodeJS.Platform;
}): Promise<void> {
  let tar: Buffer;
  try {
    tar = gunzipSync(input.bytes, { maxOutputLength: MANAGED_INSTALL_EXPANDED_MAX_BYTES });
  } catch {
    throw failInstall("extracting", "extraction_failed");
  }

  await ensureNoSymlinkDirectory(input.destination, input.destination);
  const seen = new Set<string>();
  let count = 0;

  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((value) => value === 0)) break;
    if (++count > MANAGED_INSTALL_MAX_TAR_ENTRIES) {
      throw failInstall("extracting", "extraction_failed");
    }

    const field = (start: number, end: number) =>
      header.subarray(start, end).toString("utf8").split("\0", 1)[0]!;
    const prefix = field(345, 500);
    const rawName = `${prefix ? `${prefix}/` : ""}${field(0, 100)}`
      .replace(/^\.\//u, "")
      .replace(/\/$/u, "");
    const modeText = field(100, 108).trim();
    const sizeText = field(124, 136).trim();
    const checksumText = field(148, 156).trim();
    const type = field(156, 157);

    if (!/^[0-7]+$/u.test(sizeText) || !/^[0-7]+$/u.test(checksumText)) {
      throw failInstall("extracting", "extraction_failed");
    }
    const size = Number.parseInt(sizeText, 8);
    const checksum = Number.parseInt(checksumText, 8);
    const mode = /^[0-7]+$/u.test(modeText) ? Number.parseInt(modeText, 8) : 0o644;

    let observed = 0;
    for (let i = 0; i < 512; i += 1) {
      observed += i >= 148 && i < 156 ? 32 : header[i]!;
    }
    if (checksum !== observed || size < 0 || offset + 512 + size > tar.length) {
      throw failInstall("extracting", "extraction_failed");
    }

    // Skip harmless PAX extended header metadata blocks if present, but never
    // allow links or special device nodes.
    if (type === "x" || type === "g") {
      offset += 512 + Math.ceil(size / 512) * 512;
      continue;
    }
    if (type !== "" && type !== "0" && type !== "5") {
      throw failInstall("extracting", "extraction_failed");
    }

    const rawParts = rawName.split("/");
    let relativeParts: ReadonlyArray<string>;
    if (input.stripTopLevelPackageDir) {
      if (rawParts[0] !== "package") {
        throw failInstall("extracting", "extraction_failed");
      }
      relativeParts = rawParts.slice(1);
    } else {
      relativeParts = rawParts;
    }

    const relative = relativeParts.join("/");
    if (!relative) {
      if (type === "5") {
        offset += 512 + Math.ceil(size / 512) * 512;
        continue;
      }
      throw failInstall("extracting", "extraction_failed");
    }
    if (!isValidManagedBinaryRelativePath(relative) || seen.has(relative.toLowerCase())) {
      throw failInstall("extracting", "extraction_failed");
    }
    seen.add(relative.toLowerCase());

    const target = path.join(input.destination, ...relativeParts);
    await ensureNoSymlinkDirectory(path.dirname(target), input.destination);
    if (type === "5") {
      await fs.mkdir(target, { recursive: true });
    } else {
      const payload = tar.subarray(offset + 512, offset + 512 + size);
      await fs.writeFile(target, payload, { flag: "wx" });
      if (input.platform !== "win32") {
        const executable = (mode & 0o111) !== 0;
        await fs.chmod(target, executable ? 0o755 : 0o644);
      }
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }

  if (count === 0) {
    throw failInstall("extracting", "extraction_failed");
  }
}

export function managedProviderDirectory(
  managedProvidersRoot: string,
  slug: ManagedProviderDriverSlug,
): string {
  return path.join(managedProvidersRoot, "providers", slug);
}

export function managedProviderActiveFilePath(
  managedProvidersRoot: string,
  slug: ManagedProviderDriverSlug,
): string {
  return path.join(managedProviderDirectory(managedProvidersRoot, slug), "active.json");
}

export function readActiveManagedProviderRecordSync(input: {
  readonly managedProvidersRoot: string;
  readonly driver: ProviderDriverKind;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
}): {
  readonly record: ManagedProviderActiveRecord;
  readonly generationDir: string;
  readonly binaryPath: string;
} | null {
  const slug = managedSlugForDriver(input.driver);
  if (!slug) return null;
  const platform = input.platform ?? process.platform;
  const arch = input.arch ?? process.arch;
  const activePath = managedProviderActiveFilePath(input.managedProvidersRoot, slug);
  try {
    const stat = lstatSync(activePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return null;
    const raw = JSON.parse(
      readFileSync(activePath, "utf8"),
    ) as Partial<ManagedProviderActiveRecord>;
    if (
      raw.version !== 1 ||
      raw.driver !== String(input.driver) ||
      typeof raw.generation !== "string" ||
      !GENERATION_ID_PATTERN.test(raw.generation) ||
      typeof raw.installedVersion !== "string" ||
      !parseSemver(raw.installedVersion) ||
      typeof raw.binaryRelativePath !== "string" ||
      !isValidManagedBinaryRelativePath(raw.binaryRelativePath) ||
      raw.platform !== platform ||
      raw.arch !== arch ||
      typeof raw.installedAt !== "string"
    ) {
      return null;
    }
    const generationDir = path.join(
      managedProviderDirectory(input.managedProvidersRoot, slug),
      "generations",
      raw.generation,
    );
    const binaryPath = path.join(generationDir, ...raw.binaryRelativePath.split("/"));
    const binaryStat = lstatSync(binaryPath);
    if (!binaryStat.isFile() || binaryStat.isSymbolicLink()) return null;
    return {
      record: raw as ManagedProviderActiveRecord,
      generationDir,
      binaryPath,
    };
  } catch {
    return null;
  }
}

const probeInstalledBinaryVersion = Effect.fn("ManagedProviderInstaller.probeVersion")(
  function* (input: {
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly binaryPath: string;
    readonly expectedVersion: string;
    readonly platform: NodeJS.Platform;
  }) {
    const runProbe = Effect.gen(function* () {
      const command = yield* Effect.try({
        try: () => makeWindowsSafeCommand(input.binaryPath, ["--version"]),
        catch: () => failInstall("probing", "probe_failed"),
      });
      const child = yield* input.spawner
        .spawn(command)
        .pipe(Effect.mapError(() => failInstall("probing", "probe_failed")));
      yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));

      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({
            stream: child.stdout,
            maxBytes: MANAGED_INSTALL_PROBE_OUTPUT_MAX_BYTES,
          }),
          collectUint8StreamText({
            stream: child.stderr,
            maxBytes: MANAGED_INSTALL_PROBE_OUTPUT_MAX_BYTES,
          }),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.mapError(() => failInstall("probing", "probe_failed")));

      if (Number(exitCode) !== 0) {
        return yield* failInstall("probing", "probe_failed");
      }
      const parsedVersion = parseGenericCliVersion(`${stdout.text}\n${stderr.text}`);
      if (!parsedVersion || compareSemverVersions(parsedVersion, input.expectedVersion) !== 0) {
        return yield* failInstall("probing", "probe_failed");
      }
      return parsedVersion;
    });

    return yield* runProbe.pipe(
      Effect.scoped,
      Effect.timeoutOption(Duration.millis(MANAGED_INSTALL_PROBE_TIMEOUT_MS)),
      Effect.flatMap(
        Option.match({
          onSome: Effect.succeed,
          onNone: () => Effect.fail(failInstall("probing", "probe_failed")),
        }),
      ),
    );
  },
);

async function writeActiveRecordAtomically(input: {
  readonly activePath: string;
  readonly record: ManagedProviderActiveRecord;
  readonly boundaryRoot: string;
}): Promise<void> {
  const dir = path.dirname(input.activePath);
  await ensureNoSymlinkDirectory(dir, input.boundaryRoot);
  const tempPath = path.join(dir, `active.${randomUUID().replaceAll("-", "")}.tmp`);
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(input.record, null, 2)}\n`, {
      flag: "wx",
      mode: 0o644,
    });
    await fs.rename(tempPath, input.activePath);
  } catch {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw failInstall("activating", "activation_failed");
  }
}

export const installManagedProvider = Effect.fn("ManagedProviderInstaller.install")(function* (
  options: ManagedProviderInstallOptions,
): Effect.fn.Return<
  ManagedProviderInstallResult,
  ManagedProviderInstallError,
  HttpClient.HttpClient | ChildProcessSpawner.ChildProcessSpawner
> {
  const client = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const emitPhase = (phase: ServerProviderInstallPhase, targetVersion?: string) =>
    options.onPhase ? options.onPhase({ phase, targetVersion }) : Effect.void;

  yield* emitPhase("preflight");
  const plan = yield* resolveManagedProviderDownload({
    driver: options.driver,
    platform,
    arch,
    isMusl: options.isMusl,
  });

  yield* emitPhase("downloading", plan.version);
  const downloaded = yield* readBoundedResponseBytes({
    client,
    url: plan.url,
    maxBytes: MANAGED_INSTALL_ARCHIVE_MAX_BYTES,
    timeoutMs: MANAGED_INSTALL_DOWNLOAD_TIMEOUT_MS,
    phase: "downloading",
    unavailableCategory: "download_failed",
    overflowCategory: "download_failed",
  });

  yield* emitPhase("verifying", plan.version);
  if (!verifyDownloadedSha512(downloaded, plan.digest)) {
    return yield* failInstall("verifying", "integrity_failed");
  }

  const generation = randomUUID().replaceAll("-", "");
  const providerDir = managedProviderDirectory(options.managedProvidersRoot, plan.slug);
  const stagingDir = path.join(providerDir, "staging", generation);
  const generationsDir = path.join(providerDir, "generations");
  const generationDir = path.join(generationsDir, generation);
  const activePath = managedProviderActiveFilePath(options.managedProvidersRoot, plan.slug);
  let activated = false;

  const cleanupUnactivated = Effect.promise(async () => {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    if (!activated) {
      await fs.rm(generationDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  return yield* Effect.gen(function* () {
    yield* emitPhase("extracting", plan.version);
    yield* Effect.tryPromise({
      try: async () => {
        await ensureNoSymlinkDirectory(
          path.join(providerDir, "staging"),
          options.managedProvidersRoot,
        );
        await ensureNoSymlinkDirectory(generationsDir, options.managedProvidersRoot);
        if (plan.format === "binary") {
          await ensureNoSymlinkDirectory(stagingDir, options.managedProvidersRoot);
          const binaryTarget = path.join(stagingDir, ...plan.binaryRelativePath.split("/"));
          await ensureNoSymlinkDirectory(path.dirname(binaryTarget), stagingDir);
          await fs.writeFile(binaryTarget, downloaded, { flag: "wx" });
        } else {
          await extractVerifiedTarGz({
            bytes: downloaded,
            destination: stagingDir,
            stripTopLevelPackageDir: plan.format === "npm-tgz",
            platform,
          });
        }
        const stagedBinary = path.join(stagingDir, ...plan.binaryRelativePath.split("/"));
        const binaryStat = await fs.lstat(stagedBinary);
        if (!binaryStat.isFile() || binaryStat.isSymbolicLink()) {
          throw failInstall("extracting", "extraction_failed");
        }
        if (platform !== "win32") {
          await fs.chmod(stagedBinary, 0o755);
        }
        await fs.rename(stagingDir, generationDir);
      },
      catch: (error) =>
        error instanceof ManagedProviderInstallError
          ? error
          : failInstall("extracting", "extraction_failed"),
    });

    const binaryPath = path.join(generationDir, ...plan.binaryRelativePath.split("/"));
    yield* emitPhase("probing", plan.version);
    yield* probeInstalledBinaryVersion({
      spawner,
      binaryPath,
      expectedVersion: plan.version,
      platform,
    });

    yield* emitPhase("activating", plan.version);
    const installedAt = DateTime.formatIso(yield* DateTime.now);
    const activeRecord: ManagedProviderActiveRecord = {
      version: 1,
      driver: String(plan.driver),
      generation,
      installedVersion: plan.version,
      binaryRelativePath: plan.binaryRelativePath,
      platform,
      arch,
      installedAt,
    };
    yield* Effect.tryPromise({
      try: () =>
        writeActiveRecordAtomically({
          activePath,
          record: activeRecord,
          boundaryRoot: options.managedProvidersRoot,
        }),
      catch: (error) =>
        error instanceof ManagedProviderInstallError
          ? error
          : failInstall("activating", "activation_failed"),
    });
    activated = true;

    return {
      driver: plan.driver,
      slug: plan.slug,
      generation,
      installedVersion: plan.version,
      binaryPath,
      binaryRelativePath: plan.binaryRelativePath,
    } satisfies ManagedProviderInstallResult;
  }).pipe(Effect.ensuring(cleanupUnactivated));
});
