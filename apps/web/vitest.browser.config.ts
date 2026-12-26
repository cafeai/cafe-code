import { playwright } from "@vitest/browser-playwright";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig, mergeConfig } from "vitest/config";

import browserTestPolicy from "./browser-test-policy.json" with { type: "json" };
import viteConfig from "./vite.config.ts";

const srcPath = fileURLToPath(new URL("./src", import.meta.url));
// Bind setup to each actual instance below. Inherited parent setup runs on a
// hidden browser container, which is not the selected specification's owner.
const compilationSetup = fileURLToPath(new URL("./browserCompilationSetup.ts", import.meta.url));
const { touchTimelineFile, visualizationFluidFile, reducedMotionFiles, browserStressPattern } =
  browserTestPolicy;
const touchViewport = { width: 430, height: 932 };
const browserOptions = {
  enabled: true,
  headless: true,
  locators: {
    // Existing browser fixtures use partial accessible-name queries, with
    // exact: true on queries that deliberately require the complete name.
    // Make that established matching policy explicit after the v5 change.
    exact: false,
  },
};

export default mergeConfig(
  viteConfig,
  defineConfig({
    // Keep the browser runner's transformed dependency cache apart from the
    // application dev server and Node tests, whose module environments differ.
    cacheDir: "node_modules/.vite/vitest-browser",
    optimizeDeps: {
      // Vitest 5 no longer brings Vite as its own dependency. Prebundle all
      // React entrypoints before assertions begin;
      // discovering react-dom/client later reloads the iframe mid-test.
      include: [
        "react",
        "react-dom/client",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
        // The optional terminal imports both after the owner's launch click.
        "@xterm/xterm",
        "@xterm/addon-fit",
        // Image-export validation is part of the passive artifact card graph.
        // Prebundle before its isolated motion fixture is collected, not after
        // a test starts; a late optimizer reload is not context isolation.
        "dompurify",
        // Settings test fixtures generate real plugin ZIPs in the browser.
        "fflate",
        "effect/Cron",
        // The shared plugin panel host can switch to the file viewer in the
        // reduced-motion project. Compile its Markdown and PDF graph up front.
        "@base-ui/react/dialog",
        "katex",
        "pdfjs-dist",
        "react-markdown",
        "rehype-katex",
        "remark-gfm",
        "remark-math",
        // The private diagnostic reader also runs in the separate native
        // reduced-motion context. Prebundle its observed transitive graph
        // before collection: late discovery reloads that test iframe and is
        // not an assertion or browser-input policy failure.
        "@base-ui/react/collapsible",
        "@base-ui/react/drawer",
        "@base-ui/react/popover",
        // Collapsed sidebar controls also run in the native reduced-motion
        // context. Admit their separator dependency before collection rather
        // than reoptimizing React's graph underneath an executing fixture.
        "@base-ui/react/separator",
        "@base-ui/react/tabs",
        "@base-ui/react/toast",
        "@base-ui/react/tooltip",
        "@effect/atom-react",
        "@tanstack/react-query",
        "@tanstack/react-router",
        "effect/Cause",
        "effect/Data",
        "effect/Encoding",
        "effect/Exit",
        "effect/Latch",
        "effect/Layer",
        "effect/ManagedRuntime",
        "effect/Option",
        "effect/Predicate",
        "effect/Result",
        "effect/References",
        "effect/Schedule",
        "effect/SchemaGetter",
        "effect/SchemaIssue",
        "effect/Scope",
        "effect/Stream",
        "effect/Struct",
        "effect/Tracer",
        "effect/unstable/http",
        "effect/unstable/observability",
        "effect/unstable/rpc",
        "effect/unstable/socket/Socket",
      ],
    },
    resolve: {
      alias: {
        "~": srcPath,
      },
    },
    server: {
      // The app dev server uses a fixed port, but browser tests need to allow
      // concurrent runs to claim the next available port.
      strictPort: false,
    },
    test: {
      // Vitest 5 serves the browser runner through the common API server.
      // Keep concurrent browser runs free to claim the next available port.
      api: {
        strictPort: false,
      },
      // Preserve fixtures' explicit setup/call-history behavior across the
      // Vitest 5 default change, matching the shared Node test configuration.
      clearMocks: false,
      testTimeout: 30_000,
      hookTimeout: 30_000,
      // Vitest isolates files by replacing the tester iframe, but retains its
      // owning Playwright page/context across files. A CDP device/touch override
      // on that page can therefore outlive the iframe, including after an
      // awaited reset. Initialize the one actual touch fixture in a separate
      // provider-owned context instead of changing desktop worker media state.
      // Keep root include/browser arrays absent: extending projects concatenate
      // those arrays, which would duplicate unrelated fixtures in the touch run.
      projects: [
        {
          extends: true,
          test: {
            name: "desktop",
            include: browserTestPolicy.desktopInclude,
            exclude: [
              ...configDefaults.exclude,
              touchTimelineFile,
              ...reducedMotionFiles,
              browserStressPattern,
              visualizationFluidFile,
            ],
            sequence: { groupOrder: 0 },
            browser: {
              ...browserOptions,
              provider: playwright(),
              // Retain the existing public project name and native mouse input.
              instances: [
                { browser: "chromium", name: "chromium", globalSetup: [compilationSetup] },
              ],
            },
          },
        },
        {
          extends: true,
          test: {
            name: "touch",
            include: [touchTimelineFile],
            // Supported project ordering makes the touch run wait for desktop
            // completion. Browser worker caps are per project; parallel projects
            // would add a worker above the existing aggregate limit. Neither
            // worker settings nor test/hook deadlines change, including the
            // native-host --maxWorkers=2 CLI policy inherited by both projects.
            sequence: { groupOrder: 1 },
            browser: {
              ...browserOptions,
              provider: playwright({
                contextOptions: {
                  hasTouch: true,
                  isMobile: true,
                  deviceScaleFactor: 1,
                  viewport: touchViewport,
                },
              }),
              viewport: touchViewport,
              // Vitest/Playwright owns and closes this context at runner exit;
              // it is never reused by any desktop fixture or live application.
              instances: [
                { browser: "chromium", name: "chromium-touch", globalSetup: [compilationSetup] },
              ],
            },
          },
        },
        {
          extends: true,
          test: {
            name: "visualization-fluid-motion",
            include: [visualizationFluidFile],
            // A disposable tester iframe still inherits its owning page's
            // native media policy. Full-motion solver/RAF assertions cannot
            // share a page that earlier fixtures changed through CDP. Give the
            // complete lifecycle file one provider-owned ordinary-motion
            // context instead of resetting media, mocking matchMedia or
            // changing production's reduced-motion accessibility branch.
            // Sequential groups retain the aggregate worker cap, mouse input
            // and all inherited test/hook deadlines on every native host.
            sequence: { groupOrder: 2 },
            browser: {
              ...browserOptions,
              provider: playwright({ contextOptions: { reducedMotion: "no-preference" } }),
              instances: [
                {
                  browser: "chromium",
                  name: "chromium-visualization-fluid-motion",
                  globalSetup: [compilationSetup],
                },
              ],
            },
          },
        },
        {
          extends: true,
          test: {
            name: "context-reduced-motion",
            include: reducedMotionFiles,
            // Qualify the inherited dialog's real reduced-motion behavior in
            // its own native context, after the ordinary-motion lifecycle
            // group as well as the existing desktop/touch groups.
            // Original worker caps and test/hook deadlines remain inherited.
            sequence: { groupOrder: 3 },
            browser: {
              ...browserOptions,
              provider: playwright({ contextOptions: { reducedMotion: "reduce" } }),
              instances: [
                {
                  browser: "chromium",
                  name: "chromium-context-reduced-motion",
                  globalSetup: [compilationSetup],
                },
              ],
            },
          },
        },
      ],
    },
  }),
);
