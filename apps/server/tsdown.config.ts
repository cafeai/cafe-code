import { defineConfig } from "tsdown";
// This bundler callback is outside an Effect runtime and binds emitted files
// to the native host namespace used by the version/ownership receipt writer.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { readFileSync } from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import {
  RELAY_VIEWER_MANIFEST,
  RELAY_VIEWER_MAX_MANIFEST,
  readRelayViewerManifest,
} from "@cafecode/relay/viewerBundle";
import { publishSourceDebugBuildManifest } from "../../packages/shared/src/sourceDebugBuild.ts";
import {
  publishApplicationBuildVersionManifest,
  readApplicationOutputFile,
  readSourceBuildRevision,
  resolveApplicationBuildVersion,
} from "../../packages/shared/src/applicationBuildVersion.ts";
import packageJson from "./package.json" with { type: "json" };
import { ensureNativeMcpBridge } from "./scripts/build-native-mcp-bridge.mjs";
import {
  ensureNativeProcessMonitor,
  nativeProcessMonitorBinaryName,
} from "./scripts/build-native-process-monitor.mjs";
import {
  ensureNativeWebRtcHelper,
  nativeWebRtcHelperBinaryName,
} from "./scripts/build-native-webrtc-helper.mjs";
import { prepareRuntimeDependencies } from "../../scripts/lib/prepare-runtime-dependencies.ts";

const internalPackagePrefixes = ["@cafecode/", "effect-acp", "effect-codex-app-server"];
const applicationVersion = resolveApplicationBuildVersion(
  process.env.APP_VERSION,
  packageJson.version,
);
const relayViewerManifestDigest = (() => {
  try {
    const manifest = readApplicationOutputFile(
      resolve(import.meta.dirname, "../web/dist"),
      RELAY_VIEWER_MANIFEST,
      RELAY_VIEWER_MAX_MANIFEST,
    );
    if (readRelayViewerManifest(manifest).applicationVersion === applicationVersion)
      return createHash("sha256").update(manifest).digest("hex");
    return undefined;
  } catch {
    // A standalone server-only build may have no paired browser build.
    return undefined;
  }
})();

export default defineConfig([
  {
    // SQLite runs in an owned thread so native reads and busy waits cannot
    // block HTTP heartbeats. Keep that entry in this primary build: its bytes
    // must participate in the same source and application-version receipts.
    entry: {
      bin: "src/runtimeEntry.ts",
      backend: "src/bin.ts",
      launcher: "src/launcher.ts",
      "sqlite-worker": "src/persistence/sqliteWorkerEntry.ts",
      "sqlite-worker-native": "src/persistence/sqliteWorkerNative.ts",
      "secret-runner": "src/secrets/runnerEntry.ts",
    },
    outDir: "dist",
    sourcemap: false,
    clean: true,
    // Bake identity into the emitted module, not the provider/backend's later
    // environment. Daemon health and native-client identification must agree
    // with the selected artifact even when source manifests have not been bumped.
    define: {
      __CAFE_CODE_BUILD_VERSION__: JSON.stringify(applicationVersion),
      __CAFE_SOURCE_REVISION__: JSON.stringify(readSourceBuildRevision(import.meta.dirname)),
      __CAFE_RELAY_VIEWER_MANIFEST_DIGEST__:
        JSON.stringify(relayViewerManifestDigest) ?? "undefined",
    },
    hooks: {
      "build:done": ({ options, chunks }) => {
        const root = resolve(options.cwd, options.outDir);
        const output = chunks.filter((chunk) => chunk.type === "chunk");
        const dependencies = prepareRuntimeDependencies(resolve(options.cwd, "../.."), root);
        // Compile the optional native Rust helpers (POSIX loopback MCP bridge
        // and cross-platform persistent process monitor) before publishing
        // receipts so both source-debug and application-version manifests bind
        // their exact emitted bytes whenever this host builds them.
        const nativeBridgePath = ensureNativeMcpBridge({
          outputPath: resolve(root, "cafe-mcp-bridge"),
          optional: true,
        });
        const nativeBridgeBytes = nativeBridgePath ? readFileSync(nativeBridgePath) : undefined;
        const processMonitorName = nativeProcessMonitorBinaryName();
        const processMonitorPath = ensureNativeProcessMonitor({
          outputPath: resolve(root, processMonitorName),
          optional: true,
        });
        const processMonitorBytes = processMonitorPath
          ? readFileSync(processMonitorPath)
          : undefined;
        const webRtcHelperName = nativeWebRtcHelperBinaryName();
        const webRtcHelperPath = ensureNativeWebRtcHelper({
          outputPath: resolve(root, webRtcHelperName),
          optional: true,
        });
        const webRtcHelperBytes = webRtcHelperPath ? readFileSync(webRtcHelperPath) : undefined;
        publishSourceDebugBuildManifest(
          resolve(root, "bin.mjs"),
          "server",
          [
            ...output.map((chunk) => resolve(options.cwd, chunk.outDir, chunk.fileName)),
            dependencies.file,
            ...(nativeBridgePath ? [nativeBridgePath] : []),
            ...(processMonitorPath ? [processMonitorPath] : []),
            ...(webRtcHelperPath ? [webRtcHelperPath] : []),
          ],
          {
            ...Object.fromEntries(
              output.map((chunk) => [
                resolve(options.cwd, chunk.outDir, chunk.fileName),
                chunk.code,
              ]),
            ),
            [dependencies.file]: dependencies.code,
            ...(nativeBridgePath && nativeBridgeBytes
              ? { [nativeBridgePath]: nativeBridgeBytes }
              : {}),
            ...(processMonitorPath && processMonitorBytes
              ? { [processMonitorPath]: processMonitorBytes }
              : {}),
            ...(webRtcHelperPath && webRtcHelperBytes
              ? { [webRtcHelperPath]: webRtcHelperBytes }
              : {}),
          },
        );
        publishApplicationBuildVersionManifest(root, "server", applicationVersion, {
          ...Object.fromEntries(
            output.map((chunk) => [
              relative(root, resolve(options.cwd, chunk.outDir, chunk.fileName))
                .split(sep)
                .join("/"),
              chunk.code,
            ]),
          ),
          ...(nativeBridgeBytes ? { "cafe-mcp-bridge": nativeBridgeBytes } : {}),
          ...(processMonitorBytes ? { [processMonitorName]: processMonitorBytes } : {}),
          ...(webRtcHelperBytes ? { [webRtcHelperName]: webRtcHelperBytes } : {}),
        });
      },
    },
    deps: {
      // The backend needs only patch parsing. Bundling this side-effect-aware
      // package lets the compiler discard its browser renderers/highlighters.
      alwaysBundle: (id) =>
        internalPackagePrefixes.some((prefix) => id.startsWith(prefix)) ||
        id === "@pierre/diffs" ||
        id.startsWith("@pierre/diffs/"),
      onlyBundle: false,
    },
    // The server package publishes CLI/runtime entrypoints, not a typed library API.
    // rolldown-plugin-dts currently fails or takes a very high-memory eager path here.
    dts: false,
    checks: {
      pluginTimings: false,
    },
    banner: {
      js: "#!/usr/bin/env node\n",
    },
  },
  // Providers execute a private copy of just one bridge entrypoint. Separate
  // builds are required: bundling entries together factors their shared
  // transport into a sibling chunk that is absent from that private directory.
  // Disable splitting within each build as well so future dynamic imports do
  // not reintroduce a dependency on dist or a transient AppImage mount.
  ...Object.entries({
    "mcp-bridge": "src/mcp/localBridgeEntry.ts",
    "scheduling-mcp-bridge": "src/mcp/schedulingBridgeEntry.ts",
    "visualization-mcp-bridge": "src/mcp/visualizationBridgeEntry.ts",
  }).map(([name, entry]) => ({
    entry: { [name]: entry },
    outDir: "dist",
    clean: false,
    deps: { alwaysBundle: () => true },
    outputOptions: { codeSplitting: false },
    dts: false,
    checks: { pluginTimings: false },
  })),
]);
