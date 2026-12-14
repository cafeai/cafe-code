import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import babel from "@rolldown/plugin-babel";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { readCafeCodeEnv } from "@cafecode/shared/compatEnv";
import { defineConfig } from "vite";
import { reactCompilerConfig } from "./reactCompilerConfig.ts";
import pkg from "./package.json" with { type: "json" };
import {
  readSourceBuildRevision,
  resolveApplicationBuildVersion,
} from "../../packages/shared/src/applicationBuildVersion.ts";
import { createApplicationBuildVersionPlugin } from "./buildVersionPlugin.ts";

const port = Number(process.env.PORT ?? 5733);
const host = process.env.HOST?.trim() || "localhost";
const configuredWsUrl = process.env.VITE_WS_URL?.trim();
const configuredAppVersion = resolveApplicationBuildVersion(process.env.APP_VERSION, pkg.version);
const sourcemapEnv = readCafeCodeEnv(process.env, "CAFE_CODE_WEB_SOURCEMAP")?.trim().toLowerCase();

const buildSourcemap =
  sourcemapEnv === "0" || sourcemapEnv === "false"
    ? false
    : sourcemapEnv === "hidden"
      ? "hidden"
      : sourcemapEnv === "1" || sourcemapEnv === "true";

function resolveDevProxyTarget(wsUrl: string | undefined): string | undefined {
  if (!wsUrl) {
    return undefined;
  }

  try {
    const url = new URL(wsUrl);
    if (url.protocol === "ws:") {
      url.protocol = "http:";
    } else if (url.protocol === "wss:") {
      url.protocol = "https:";
    }
    url.pathname = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

function isLoopbackProxyTarget(targetUrl: string | undefined): boolean {
  if (!targetUrl) {
    return false;
  }

  try {
    const normalizedHostname = new URL(targetUrl).hostname
      .trim()
      .toLowerCase()
      .replace(/^\[(.*)\]$/, "$1");
    return (
      normalizedHostname === "localhost" ||
      normalizedHostname === "127.0.0.1" ||
      normalizedHostname === "::1"
    );
  } catch {
    return false;
  }
}

const devProxyTarget = resolveDevProxyTarget(configuredWsUrl);
const devProxyChangeOrigin = !isLoopbackProxyTarget(devProxyTarget);

export default defineConfig({
  plugins: [
    tanstackRouter(),
    react(),
    babel(reactCompilerConfig),
    tailwindcss(),
    createApplicationBuildVersionPlugin(configuredAppVersion),
  ],
  optimizeDeps: {
    include: [
      "@pierre/diffs",
      "@noble/hashes/sha2.js",
      "effect/Array",
      "effect/Order",
      "unified",
      "remark-parse",
      // This parser-owned decoder is imported by math/link normalization.
      // Prebundle it so cold browser tests do not reload during assertions.
      "micromark-util-decode-string",
    ],
  },
  define: {
    // In dev mode, tell the renderer where the WebSocket server lives
    "import.meta.env.VITE_WS_URL": JSON.stringify(configuredWsUrl ?? ""),
    "import.meta.env.APP_VERSION": JSON.stringify(configuredAppVersion),
    "import.meta.env.CAFE_SOURCE_REVISION": JSON.stringify(
      readSourceBuildRevision(import.meta.dirname),
    ),
  },
  resolve: {
    tsconfigPaths: true,
  },
  server: {
    host,
    port,
    strictPort: true,
    ...(devProxyTarget
      ? {
          proxy: {
            "/.well-known": {
              target: devProxyTarget,
              changeOrigin: devProxyChangeOrigin,
            },
            "/api": {
              target: devProxyTarget,
              changeOrigin: devProxyChangeOrigin,
            },
            "/attachments": {
              target: devProxyTarget,
              changeOrigin: devProxyChangeOrigin,
            },
            "/ws": {
              target: devProxyTarget,
              changeOrigin: devProxyChangeOrigin,
              ws: true,
            },
          },
        }
      : {}),
    hmr: {
      // Explicit config so Vite's HMR WebSocket connects reliably
      // inside Electron's BrowserWindow. Vite 8 uses console.debug for
      // connection logs — enable "Verbose" in DevTools to see them.
      protocol: "ws",
      host,
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: buildSourcemap,
    chunkSizeWarningLimit: 3500,
    rolldownOptions: {
      input: ["index.html", "relay-launcher.html", "relay-frame.html"],
      checks: {
        invalidAnnotation: false,
        pluginTimings: false,
      },
    },
  },
});
