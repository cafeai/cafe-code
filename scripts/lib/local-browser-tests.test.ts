import { describe, expect, it } from "vitest";
import { runLocalBrowserTestPlan } from "./local-browser-tests.ts";
import type { CompleteLocalBrowserSelection } from "./browser-test-selection.ts";
import type { LocalVerificationCache } from "./local-verification-cache.ts";

const selection: CompleteLocalBrowserSelection = {
  desktopFiles: ["src/components/fixture.browser.tsx"],
  touchFiles: ["src/components/touch.browser.tsx"],
  fluidFiles: [],
  reducedMotionFiles: [],
  mermaidSecurityFiles: [],
  mermaidFamilyFiles: [],
  imageExportFiles: [],
  inlineFiles: [],
};
const steps = [
  { name: "prepare", args: ["exec", "node", "owned-fixture-preparation.ts"] },
  {
    name: "desktop",
    args: [
      "workspace",
      "@cafecode/web",
      "test:browser",
      ...selection.desktopFiles,
      "--project=desktop",
      "--maxWorkers=2",
    ],
  },
  {
    name: "bridge",
    args: ["workspace", "@cafeai/cafe-code", "exec", "vitest"],
    env: { CAFE_FIXTURE: "private-artifact" },
  },
  {
    name: "default-project",
    args: [
      "workspace",
      "@cafecode/web",
      "test:browser",
      ...selection.desktopFiles,
      "--maxWorkers=2",
    ],
  },
];
describe("local whole-browser-group reuse", () => {
  it("retains fresh artifact IO and exact native group order without restoring browser state", async () => {
    const qualified: string[] = [];
    const executed: string[] = [];
    const order: string[] = [];
    const cache: LocalVerificationCache = {
      async run(task) {
        qualified.push(task.id);
        order.push(task.id);
        expect(task.scope.kind).toBe("browser");
        if (task.scope.kind === "browser") {
          expect(task.scope.files).toEqual(selection.desktopFiles);
          expect(task.scope.projects).toEqual(["desktop"]);
        }
        expect(task.args).toContain("--maxWorkers=2");
        return { status: "reused", message: "REUSED synthetic complete native group." };
      },
    };
    await runLocalBrowserTestPlan(
      import.meta.dirname,
      steps,
      selection,
      new AbortController().signal,
      cache,
      async ([step], options) => {
        executed.push(step!.name);
        order.push(step!.name);
        expect(options?.cwd).toBe(import.meta.dirname);
        if (step!.name === "bridge")
          expect(options?.environment?.CAFE_FIXTURE).toBe("private-artifact");
      },
    );
    expect(executed).toEqual(["prepare", "bridge"]);
    expect(qualified).toEqual(["browser:desktop", "browser:default-project"]);
    expect(order).toEqual(["prepare", "browser:desktop", "bridge", "browser:default-project"]);
  });

  it("stops on the original failure or cancellation without admitting another native group", async () => {
    const failure = new Error("Original preparation failure.");
    await expect(
      runLocalBrowserTestPlan(
        import.meta.dirname,
        steps,
        selection,
        new AbortController().signal,
        undefined,
        async () => {
          throw failure;
        },
      ),
    ).rejects.toBe(failure);
    const controller = new AbortController();
    let calls = 0;
    await expect(
      runLocalBrowserTestPlan(
        import.meta.dirname,
        steps,
        selection,
        controller.signal,
        undefined,
        async () => {
          calls += 1;
          controller.abort();
        },
      ),
    ).rejects.toThrow("cancelled");
    expect(calls).toBe(1);
  });
});
