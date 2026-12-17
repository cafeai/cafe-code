// @effect-diagnostics nodeBuiltinImport:off
import { fileURLToPath } from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import { parseGeminiLoginStatusEmail, readGeminiAccountEmail } from "./GeminiAcpAccount.ts";

const fixture = fileURLToPath(new URL("../testUtils/geminiAcpFixture.cjs", import.meta.url));

describe("GeminiAcpAccount", () => {
  it("parses strict single-line signed-in emails and rejects malformed output", () => {
    expect(parseGeminiLoginStatusEmail("Signed in as user@example.com (Google OAuth).\n")).toBe(
      "user@example.com",
    );
    expect(
      parseGeminiLoginStatusEmail(
        "Signed in as User.Name+work@sub.example.co.jp (Gemini Enterprise).",
      ),
    ).toBe("User.Name+work@sub.example.co.jp");
    expect(parseGeminiLoginStatusEmail("Signed in as person@example.com.")).toBe(
      "person@example.com",
    );
    expect(parseGeminiLoginStatusEmail("Signed in as person@example.com")).toBe(
      "person@example.com",
    );

    expect(parseGeminiLoginStatusEmail("Signed in (Google OAuth).")).toBeUndefined();
    expect(
      parseGeminiLoginStatusEmail("Error: not signed in; run 'agy login' to sign in"),
    ).toBeUndefined();
    expect(
      parseGeminiLoginStatusEmail("Signed in as not-an-email (Google OAuth)."),
    ).toBeUndefined();
    expect(parseGeminiLoginStatusEmail("Signed in as a@localhost (Google OAuth).")).toBeUndefined();
    expect(parseGeminiLoginStatusEmail("Signed in as a@b..com (Google OAuth).")).toBeUndefined();
    expect(parseGeminiLoginStatusEmail("Signed in as a@b.com.. (Google OAuth).")).toBeUndefined();
    expect(
      parseGeminiLoginStatusEmail("Signed in as @example.com (Google OAuth)."),
    ).toBeUndefined();
    expect(parseGeminiLoginStatusEmail("Signed in as user@ (Google OAuth).")).toBeUndefined();
    expect(
      parseGeminiLoginStatusEmail("Signed in as user@example.com (Google OAuth).\nextra line"),
    ).toBeUndefined();
    expect(
      parseGeminiLoginStatusEmail("Signed in as user\u202E@example.com (Google OAuth)."),
    ).toBeUndefined();
    expect(
      parseGeminiLoginStatusEmail("Signed in as user\u0007@example.com (Google OAuth)."),
    ).toBeUndefined();
    const overlongLocal = "a".repeat(245);
    expect(
      parseGeminiLoginStatusEmail(`Signed in as ${overlongLocal}@example.com (Google OAuth).`),
    ).toBeUndefined();
  });

  it.live("skips spawning before 1.5.28 and enforces private-home flag ordering on 1.5.28+", () =>
    Effect.gen(function* () {
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const nativeHome = yield* fs.makeTempDirectoryScoped({
        prefix: "cafecode-gemini-account-test-",
      });
      const launches: Array<{
        readonly args: ReadonlyArray<string>;
        readonly forceFile: string | undefined;
      }> = [];
      let customEnv: Record<string, string> = {};
      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand" || command.command !== process.execPath) {
          return native.spawn(command);
        }
        launches.push({
          args: command.args,
          forceFile: command.options.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
        });
        return native.spawn(
          ChildProcess.make(command.command, [fixture, ...command.args], {
            ...command.options,
            env: {
              ...command.options.env,
              CAFE_GEMINI_FIXTURE_NATIVE_VERSION: "1.5.28",
              ...customEnv,
            },
          }),
        );
      });

      const unsupported = yield* readGeminiAccountEmail({
        binaryPath: process.execPath,
        version: "1.5.27",
        nativeHome,
        environment: {},
        spawner,
        fs,
      });
      expect(unsupported).toBeUndefined();
      expect(launches).toEqual([]);

      customEnv = { CAFE_GEMINI_FIXTURE_ACCOUNT_EMAIL: "alice@example.com" };
      const reported = yield* readGeminiAccountEmail({
        binaryPath: process.execPath,
        version: "1.5.28",
        nativeHome,
        environment: {},
        spawner,
        fs,
      });
      expect(reported).toBe("alice@example.com");
      expect(launches).toHaveLength(1);
      const launch = launches[0]!;
      expect(launch.forceFile).toBe("1");
      const homeIndex = launch.args.indexOf("--gemini_dir");
      const loginIndex = launch.args.indexOf("login");
      expect(homeIndex).toBeGreaterThanOrEqual(0);
      expect(launch.args[homeIndex + 1]).toBe(nativeHome);
      expect(loginIndex).toBeGreaterThan(homeIndex);
      expect(launch.args.slice(loginIndex)).toEqual(["login", "--status"]);

      customEnv = {
        CAFE_GEMINI_FIXTURE_LOGIN_STATUS_EXIT_CODE: "1",
        CAFE_GEMINI_FIXTURE_LOGIN_STATUS_STDOUT: "Signed in as stale@example.com (Google OAuth).\n",
      };
      expect(
        yield* readGeminiAccountEmail({
          binaryPath: process.execPath,
          version: "1.5.28",
          nativeHome,
          environment: {},
          spawner,
          fs,
        }),
      ).toBeUndefined();

      customEnv = {
        CAFE_GEMINI_FIXTURE_LOGIN_STATUS_EXIT_CODE: "0",
        CAFE_GEMINI_FIXTURE_LOGIN_STATUS_STDOUT: `Signed in as ${"a".repeat(4_200)}@example.com\n`,
      };
      expect(
        yield* readGeminiAccountEmail({
          binaryPath: process.execPath,
          version: "1.5.28",
          nativeHome,
          environment: {},
          spawner,
          fs,
        }),
      ).toBeUndefined();

      customEnv = {
        CAFE_GEMINI_FIXTURE_LOGIN_STATUS_EXIT_CODE: "0",
        CAFE_GEMINI_FIXTURE_LOGIN_STATUS_STDOUT: "Authenticated with unknown format\n",
      };
      expect(
        yield* readGeminiAccountEmail({
          binaryPath: process.execPath,
          version: "1.5.28",
          nativeHome,
          environment: {},
          spawner,
          fs,
        }),
      ).toBeUndefined();
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
