import { describe, expect, it } from "vitest";
import {
  localVerificationPlan as completePlan,
  parseLocalVerificationArguments,
  type LocalVerificationOptions,
} from "./local-verification-plan.ts";
import { nodeTestPlan, type TestStep } from "./test-run-plan.ts";

const isTypecheck = (step: TestStep) => step.args.some((arg) => arg.endsWith("typecheck-local.ts"));
const isLocalNode = (step: TestStep) =>
  step.args.some((arg) => arg.endsWith("node-tests-local.ts"));

// Complete-graph controls exercise the bounded two-workspace all-fresh replay.
// The explicitly selected CI-parity lane is qualified separately below.
const localVerificationPlan = (
  options: LocalVerificationOptions = { typecheckConcurrency: 3, testConcurrency: 2 },
  platform: NodeJS.Platform = process.platform,
) => completePlan({ ...options, fresh: true }, platform);

describe("complete local verification", () => {
  it("retains default bounded reuse, compiler ordering and all-fresh --fresh override", () => {
    const defaults = parseLocalVerificationArguments([]);
    expect(defaults).toEqual({ typecheckConcurrency: 3, testConcurrency: 2 });
    const steps = completePlan(defaults);
    const typecheck = steps.find(isTypecheck)!;
    const node = steps.filter(isLocalNode);
    const browser = steps.findIndex((step) => step.args[0] === "test:browser:local");
    expect(steps.indexOf(typecheck)).toBe(3);
    expect(typecheck.args).toContain("--reuse-local-results");
    expect(typecheck.args).toContain("--concurrency=3");
    expect(typecheck.env).toBeUndefined();
    expect(node.length).toBe(process.platform === "win32" ? 1 : 2);
    expect(node[0]?.args).toEqual(
      expect.arrayContaining(["--phase=main", "--concurrency=2", "--reuse-local-results"]),
    );
    if (process.platform !== "win32") {
      expect(node[1]?.args).toEqual(
        expect.arrayContaining(["--phase=codex-tail", "--concurrency=1", "--reuse-local-results"]),
      );
      expect(steps.indexOf(node[1]!)).toBeLessThan(browser);
    }
    expect(steps[browser]?.args).toEqual(["test:browser:local", "--reuse-local-results"]);
    expect(steps.slice(0, 3).every((step) => !step.args.includes("--reuse-local-results"))).toBe(
      true,
    );
    expect(steps.at(-1)?.args).toEqual(["build:desktop", "--force", "--concurrency=1"]);
    expect(steps.at(-1)?.env?.CAFE_CODE_ASSET_COMPRESSION_CACHE).toMatch(
      /[/\\]\.logs[/\\]local-asset-compression$/,
    );

    const fresh = localVerificationPlan();
    expect(fresh.every((step) => !step.args.includes("--reuse-local-results"))).toBe(true);
    expect(fresh.find(isLocalNode)?.args).toContain("--concurrency=2");
    expect(parseLocalVerificationArguments(["--fresh"])).toEqual({
      typecheckConcurrency: 3,
      testConcurrency: 2,
      fresh: true,
    });
  });

  it("uses the exact unchanged CI Node plan when --test-concurrency=ci is selected", () => {
    for (const [platform, fresh] of [
      ["darwin", false],
      ["win32", true],
    ] as const) {
      const options = parseLocalVerificationArguments(
        fresh ? ["--test-concurrency=ci", "--fresh"] : ["--test-concurrency=ci"],
      );
      const steps = completePlan(options, platform);
      const nodes = steps.filter((step) => step.args[0] === "test");
      expect(nodes).toEqual(nodeTestPlan(platform));
      expect(steps.some(isLocalNode)).toBe(false);
      if (platform !== "win32") {
        expect(nodes[0]!.args).toContain("--filter=!effect-codex-app-server");
        expect(nodes[1]!.args).toContain("--filter=effect-codex-app-server");
        expect(steps.indexOf(nodes[0]!)).toBeLessThan(steps.indexOf(nodes[1]!));
      }
      const browser = steps.findIndex((step) => step.args[0] === "test:browser:local");
      expect(browser).toBeGreaterThan(steps.indexOf(nodes.at(-1)!));
      expect(steps.at(-1)?.args).toEqual(["build:desktop", "--force", "--concurrency=1"]);
      expect(Boolean(steps.find(isTypecheck)?.args.includes("--reuse-local-results"))).toBe(!fresh);
      expect(Boolean(steps[browser]?.args.includes("--reuse-local-results"))).toBe(!fresh);
    }
  });

  it("applies independent typecheck and test concurrency overrides in either order", () => {
    const first = parseLocalVerificationArguments([
      "--typecheck-concurrency=1",
      "--test-concurrency=3",
    ]);
    const reversed = parseLocalVerificationArguments([
      "--test-concurrency=3",
      "--typecheck-concurrency=1",
    ]);
    expect(first).toEqual({ typecheckConcurrency: 1, testConcurrency: 3 });
    expect(reversed).toEqual(first);
    const steps = localVerificationPlan(first, "linux");
    expect(steps.find(isTypecheck)?.args).toContain("--concurrency=1");
    const nodes = steps.filter(isLocalNode);
    expect(nodes).toHaveLength(2);
    expect(nodes[0]!.args).toContain("--concurrency=3");
    expect(nodes[1]!.args).toEqual(
      expect.arrayContaining(["--phase=codex-tail", "--concurrency=1"]),
    );
    expect(steps.at(-1)?.args).toEqual(["build:desktop", "--force", "--concurrency=1"]);
  });

  it("rejects duplicate, ambiguous, selection/skip and out-of-policy arguments", () => {
    for (const args of [
      ["--fresh", "--fresh"],
      ["--typecheck-concurrency=0"],
      ["--typecheck-concurrency=1", "--typecheck-concurrency=2"],
      ["--test-concurrency=CI"],
      ["--test-concurrency=ci", "--test-concurrency=2"],
      ["--skip=browser"],
      ["--filter=@cafecode/web"],
      ["src/selected.test.ts"],
      ["--"],
    ])
      expect(() => parseLocalVerificationArguments(args)).toThrow("selection and skip");

    expect(() =>
      localVerificationPlan({
        typecheckConcurrency: 4,
        testConcurrency: 2,
      } as unknown as LocalVerificationOptions),
    ).toThrow("exactly 1, 2 or 3");
    expect(() =>
      localVerificationPlan({
        typecheckConcurrency: 1,
        testConcurrency: undefined,
      } as unknown as LocalVerificationOptions),
    ).toThrow("exactly 1, 2 or 3");
  });
});
