import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { CodexSettings } from "@cafecode/contracts";
import {
  CodexShadowHomeError,
  codexLoginHomePath,
  isCodexShadowLocalEntryName,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
  shouldShareCodexShadowEntryName,
  withCodexHomeLayoutEnvironment,
} from "./CodexHomeLayout.ts";
import { codexLoginFixture } from "../testUtils/codexLoginFixture.ts";

const encodeProviderJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeCodexSettingsValue = Schema.decodeSync(CodexSettings);

const decodeCodexSettings = (input: {
  readonly enabled?: boolean;
  readonly homePath?: string;
  readonly shadowHomePath?: string;
  readonly customModels?: readonly string[];
  readonly binaryPath?: string;
}): CodexSettings => decodeCodexSettingsValue(input);

const makeTempDir = Effect.fn("CodexHomeLayout.test.makeTempDir")(function* (prefix: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix });
});

const writeTextFile = Effect.fn("CodexHomeLayout.test.writeTextFile")(function* (
  filePath: string,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fileSystem.writeFileString(filePath, contents);
});

it.layer(NodeServices.layer)("CodexHomeLayout", (it) => {
  describe("resolveCodexHomeLayout", () => {
    it.effect("uses direct CODEX_HOME when no shadow home is configured", () =>
      Effect.gen(function* () {
        const homePath = yield* makeTempDir("t3code-codex-home-");

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath,
          }),
        );

        expect(layout).toMatchObject({
          mode: "direct",
          sharedHomePath: homePath,
          effectiveHomePath: homePath,
          continuationKey: `codex:home:${homePath}`,
        });
        expect(codexLoginHomePath(layout, "shared")).toBe(homePath);
        expect(codexLoginHomePath(layout, "shadow")).toBe(homePath);
      }),
    );

    it.effect("uses the shared home for continuation and the shadow home for runtime", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        expect(layout).toMatchObject({
          mode: "authOverlay",
          sharedHomePath: sharedHome,
          effectiveHomePath: shadowHome,
          continuationKey: `codex:home:${sharedHome}`,
        });
        expect(codexLoginHomePath(layout, "shared")).toBe(sharedHome);
        expect(codexLoginHomePath(layout, "shadow")).toBe(shadowHome);
      }),
    );
  });

  describe("withCodexHomeLayoutEnvironment", () => {
    it.effect("pairs overlay SQLite with shared rollouts without changing the auth home", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const sharedHome = path.resolve("shared-codex-home");
        const shadowHome = path.resolve("private-codex-auth-home");
        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
        );
        const environment = Object.freeze({
          CODEX_HOME: shadowHome,
          CAFE_CODE_TEST_ENVIRONMENT: "preserved",
        });

        const resolved = withCodexHomeLayoutEnvironment(layout, environment);

        expect(resolved).toEqual({
          ...environment,
          CODEX_SQLITE_HOME: sharedHome,
        });
        expect(resolved).not.toBe(environment);
        expect(environment).not.toHaveProperty("CODEX_SQLITE_HOME");
        expect(layout.effectiveHomePath).toBe(shadowHome);
      }),
    );

    it.effect("treats blank SQLite environment values as an absent upstream default", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: path.resolve("shared-codex-home"),
            shadowHomePath: path.resolve("private-codex-auth-home"),
          }),
        );
        for (const value of [undefined, "", " \t\n "]) {
          const environment = Object.freeze({ CODEX_SQLITE_HOME: value });
          expect(withCodexHomeLayoutEnvironment(layout, environment).CODEX_SQLITE_HOME).toBe(
            layout.sharedHomePath,
          );
          expect(environment.CODEX_SQLITE_HOME).toBe(value);
        }
      }),
    );

    it.effect("preserves explicit caller SQLite environment settings exactly", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: path.resolve("shared-codex-home"),
            shadowHomePath: path.resolve("private-codex-auth-home"),
          }),
        );
        for (const value of [path.resolve("custom-sqlite-home"), " relative-sqlite-home "]) {
          const environment = Object.freeze({ CODEX_SQLITE_HOME: value });
          expect(withCodexHomeLayoutEnvironment(layout, environment)).toBe(environment);
        }
      }),
    );

    it.effect("does not change direct-home environments, including blank explicit values", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        for (const homePath of ["", path.resolve("direct-codex-home")]) {
          const layout = yield* resolveCodexHomeLayout(decodeCodexSettings({ homePath }));
          for (const value of [undefined, "", " \t ", path.resolve("custom-sqlite-home")]) {
            const environment = Object.freeze({ CODEX_SQLITE_HOME: value });
            expect(withCodexHomeLayoutEnvironment(layout, environment)).toBe(environment);
          }
        }
      }),
    );
  });

  describe("materializeCodexShadowHome", () => {
    it.effect(
      "materializes a shadow home with shared config/session links and refreshed private auth",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const configuredSqliteHome = path.join(sharedHome, "configured-sqlite");
          const sharedConfig = `model = "gpt-5-codex"\nsqlite_home = ${encodeProviderJsonString(configuredSqliteHome)}\n`;

          yield* fileSystem.makeDirectory(path.join(sharedHome, "sessions"));
          yield* writeTextFile(path.join(sharedHome, "config.toml"), sharedConfig);
          yield* writeTextFile(path.join(sharedHome, "state_5.sqlite"), "shared-state-db");
          yield* writeTextFile(path.join(sharedHome, "state_5.sqlite-wal"), "shared-state-wal");
          yield* writeTextFile(path.join(sharedHome, "logs_2.sqlite"), "shared-logs-db");
          yield* writeTextFile(path.join(sharedHome, "goals_1.sqlite"), "shared-goals-db");
          yield* writeTextFile(
            path.join(sharedHome, "models_cache.json"),
            '{"models":["shared"]}\n',
          );
          yield* writeTextFile(path.join(sharedHome, "auth.json"), '{"shared":true}\n');
          yield* fileSystem.makeDirectory(shadowHome, { recursive: true });
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');
          yield* writeTextFile(path.join(shadowHome, "state_5.sqlite"), "shadow-state-db");
          if (process.platform !== "win32") {
            yield* fileSystem.symlink(
              path.join(sharedHome, "goals_1.sqlite"),
              path.join(shadowHome, "goals_1.sqlite"),
            );
            yield* fileSystem.symlink(
              path.join(sharedHome, "models_cache.json"),
              path.join(shadowHome, "models_cache.json"),
            );
          }

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout);
          const environment = withCodexHomeLayoutEnvironment(layout, {});

          const sessionsExists = yield* fileSystem.exists(path.join(shadowHome, "sessions"));
          const configContents = yield* fileSystem.readFileString(
            path.join(shadowHome, "config.toml"),
          );
          const modelsCacheExists = yield* fileSystem.exists(
            path.join(shadowHome, "models_cache.json"),
          );
          const stateLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "state_5.sqlite"))
            .pipe(Effect.result);
          const stateContents = yield* fileSystem.readFileString(
            path.join(shadowHome, "state_5.sqlite"),
          );
          const stateWalExists = yield* fileSystem.exists(
            path.join(shadowHome, "state_5.sqlite-wal"),
          );
          const logsDbExists = yield* fileSystem.exists(path.join(shadowHome, "logs_2.sqlite"));
          const goalsDbExists = yield* fileSystem.exists(path.join(shadowHome, "goals_1.sqlite"));
          const authLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "auth.json"))
            .pipe(Effect.result);
          const authContents = yield* fileSystem.readFileString(path.join(shadowHome, "auth.json"));

          expect(sessionsExists).toBe(true);
          // The helper supplies only an environment fallback. The unchanged
          // upstream config retains its higher-precedence explicit SQLite home.
          expect(environment.CODEX_SQLITE_HOME).toBe(sharedHome);
          expect(configContents).toBe(sharedConfig);
          if (process.platform !== "win32") {
            const sessionsTarget = yield* fileSystem.readLink(path.join(shadowHome, "sessions"));
            const configTarget = yield* fileSystem.readLink(path.join(shadowHome, "config.toml"));
            expect(sessionsTarget).toBe(path.join(sharedHome, "sessions"));
            expect(configTarget).toBe(path.join(sharedHome, "config.toml"));
          }
          expect(modelsCacheExists).toBe(false);
          expect(stateLinkResult._tag).toBe("Failure");
          expect(stateContents).toBe("shadow-state-db");
          expect(stateWalExists).toBe(false);
          expect(logsDbExists).toBe(false);
          expect(goalsDbExists).toBe(false);
          expect(authLinkResult._tag).toBe("Failure");
          expect(authContents).toContain("shared");
        }),
    );

    it.effect("copies shared auth into a new shadow home without symlinking it", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");

        yield* writeTextFile(path.join(sharedHome, "auth.json"), '{"shared":true}\n');

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        yield* materializeCodexShadowHome(layout);

        const authLinkResult = yield* fileSystem
          .readLink(path.join(shadowHome, "auth.json"))
          .pipe(Effect.result);
        const authContents = yield* fileSystem.readFileString(path.join(shadowHome, "auth.json"));

        expect(authLinkResult._tag).toBe("Failure");
        expect(authContents).toContain("shared");
      }),
    );

    it.effect("refreshes an existing private shadow auth copy from the shared auth", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");

        yield* writeTextFile(path.join(sharedHome, "auth.json"), '{"token":"fresh"}\n');
        yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"token":"revoked"}\n');

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        yield* materializeCodexShadowHome(layout);

        const authLinkResult = yield* fileSystem
          .readLink(path.join(shadowHome, "auth.json"))
          .pipe(Effect.result);
        const authContents = yield* fileSystem.readFileString(path.join(shadowHome, "auth.json"));

        expect(authLinkResult._tag).toBe("Failure");
        expect(authContents).toBe('{"token":"fresh"}\n');
      }),
    );

    it.effect("publishes a newer renewal of the same login back to the shared auth", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");
        // Codex renewed the login inside the shadow home and rotated the
        // single-use refresh token; the shared copy still holds the consumed one.
        const consumed = codexLoginFixture({
          refreshToken: "rt-consumed",
          lastRefresh: "2026-10-25T18:43:53Z",
        });
        const renewed = codexLoginFixture({
          refreshToken: "rt-renewed",
          lastRefresh: "2026-11-04T19:00:00Z",
        });
        yield* writeTextFile(path.join(sharedHome, "auth.json"), consumed);
        yield* writeTextFile(path.join(shadowHome, "auth.json"), renewed);

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
        );
        yield* materializeCodexShadowHome(layout);

        expect(yield* fileSystem.readFileString(path.join(shadowHome, "auth.json"))).toBe(renewed);
        expect(yield* fileSystem.readFileString(path.join(sharedHome, "auth.json"))).toBe(renewed);
        if (process.platform !== "win32") {
          const sharedMode = (yield* fileSystem.stat(path.join(sharedHome, "auth.json"))).mode;
          expect(sharedMode & 0o777).toBe(0o600);
        }
        // A later materialization is a no-op once both copies agree.
        yield* materializeCodexShadowHome(layout);
        expect(yield* fileSystem.readFileString(path.join(sharedHome, "auth.json"))).toBe(renewed);
      }),
    );

    it.effect("keeps a different user's shared login over an older process's renewal", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");
        const newLogin = codexLoginFixture({
          subject: "user-2",
          refreshToken: "rt-user-2",
          lastRefresh: "2026-11-04T18:00:00Z",
        });
        const oldUserRenewal = codexLoginFixture({
          subject: "user-1",
          refreshToken: "rt-user-1",
          lastRefresh: "2026-11-04T19:00:00Z",
        });
        yield* writeTextFile(path.join(sharedHome, "auth.json"), newLogin);
        yield* writeTextFile(path.join(shadowHome, "auth.json"), oldUserRenewal);

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
        );
        yield* materializeCodexShadowHome(layout);

        expect(yield* fileSystem.readFileString(path.join(sharedHome, "auth.json"))).toBe(newLogin);
        expect(yield* fileSystem.readFileString(path.join(shadowHome, "auth.json"))).toBe(newLogin);
      }),
    );

    it.effect("keeps an explicit shadow auth copy when the shadow is the auth source", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");

        yield* writeTextFile(path.join(sharedHome, "auth.json"), '{"token":"default"}\n');
        yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"token":"shadow"}\n');

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        yield* materializeCodexShadowHome(layout, { authSource: "shadow" });

        const authContents = yield* fileSystem.readFileString(path.join(shadowHome, "auth.json"));
        expect(authContents).toBe('{"token":"shadow"}\n');
      }),
    );

    it.effect(
      "does not create shadow auth from shared auth when the shadow is the auth source",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* writeTextFile(path.join(sharedHome, "auth.json"), '{"token":"default"}\n');

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout, { authSource: "shadow" });

          const authExists = yield* fileSystem.exists(path.join(shadowHome, "auth.json"));
          expect(authExists).toBe(false);
        }),
    );

    it.effect("removes a stale shadow auth copy when the shared auth is gone", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");

        yield* fileSystem.makeDirectory(sharedHome, { recursive: true });
        yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"token":"revoked"}\n');

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        yield* materializeCodexShadowHome(layout);

        const authExists = yield* fileSystem.exists(path.join(shadowHome, "auth.json"));
        expect(authExists).toBe(false);
      }),
    );

    it.effect("accepts Codex-created shadow-local runtime directories and databases", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");

        yield* fileSystem.makeDirectory(path.join(sharedHome, "log"));
        yield* fileSystem.makeDirectory(path.join(sharedHome, "memories"));
        yield* fileSystem.makeDirectory(path.join(sharedHome, "tmp"));
        yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
        yield* writeTextFile(path.join(sharedHome, "logs_2.sqlite-shm"), "shared-shm");
        yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');
        yield* fileSystem.makeDirectory(path.join(shadowHome, "log"), { recursive: true });
        yield* fileSystem.makeDirectory(path.join(shadowHome, "memories"), { recursive: true });
        yield* fileSystem.makeDirectory(path.join(shadowHome, "tmp"), { recursive: true });
        yield* writeTextFile(path.join(shadowHome, "logs_2.sqlite-shm"), "shadow-shm");

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        yield* materializeCodexShadowHome(layout);

        const configContents = yield* fileSystem.readFileString(
          path.join(shadowHome, "config.toml"),
        );
        const logLinkResult = yield* fileSystem
          .readLink(path.join(shadowHome, "log"))
          .pipe(Effect.result);
        const memoriesLinkResult = yield* fileSystem
          .readLink(path.join(shadowHome, "memories"))
          .pipe(Effect.result);
        const tmpLinkResult = yield* fileSystem
          .readLink(path.join(shadowHome, "tmp"))
          .pipe(Effect.result);
        const logsShmLinkResult = yield* fileSystem
          .readLink(path.join(shadowHome, "logs_2.sqlite-shm"))
          .pipe(Effect.result);
        const logsShmContents = yield* fileSystem.readFileString(
          path.join(shadowHome, "logs_2.sqlite-shm"),
        );

        expect(configContents).toBe('model = "gpt-5-codex"\n');
        if (process.platform !== "win32") {
          const configTarget = yield* fileSystem.readLink(path.join(shadowHome, "config.toml"));
          expect(configTarget).toBe(path.join(sharedHome, "config.toml"));
        }
        expect(logLinkResult._tag).toBe("Failure");
        expect(memoriesLinkResult._tag).toBe("Failure");
        expect(tmpLinkResult._tag).toBe("Failure");
        expect(logsShmLinkResult._tag).toBe("Failure");
        expect(logsShmContents).toBe("shadow-shm");
      }),
    );

    it.effect("rejects shadow homes that point at the shared home", () =>
      Effect.gen(function* () {
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: sharedHome,
          }),
        );

        const error = yield* materializeCodexShadowHome(layout).pipe(Effect.flip);

        expect(error).toBeInstanceOf(CodexShadowHomeError);
      }),
    );

    it.effect("handles shared entries that already exist in the shadow home as real files", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");
        yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
        yield* writeTextFile(path.join(shadowHome, "config.toml"), 'model = "local"\n');

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        if (process.platform === "win32") {
          yield* materializeCodexShadowHome(layout);
          const configContents = yield* fileSystem.readFileString(
            path.join(shadowHome, "config.toml"),
          );
          expect(configContents).toBe('model = "gpt-5-codex"\n');
          return;
        }

        // A home the user chose keeps the configuration they put in it.
        yield* materializeCodexShadowHome(layout);
        expect(yield* fileSystem.readFileString(path.join(shadowHome, "config.toml"))).toBe(
          'model = "local"\n',
        );

        // The same file in a home Cafe created came from Codex: use the shared
        // one, but leave the replaced copy where it can be recovered.
        yield* materializeCodexShadowHome(layout, { cafeOwnedHome: true });
        expect(yield* fileSystem.readLink(path.join(shadowHome, "config.toml"))).toBe(
          path.join(sharedHome, "config.toml"),
        );
        expect(yield* fileSystem.readFileString(path.join(sharedHome, "config.toml"))).toBe(
          'model = "gpt-5-codex"\n',
        );
        const backups = (yield* fileSystem.readDirectory(shadowHome)).filter((name) =>
          name.startsWith("config.toml.cafe-backup-"),
        );
        expect(backups).toHaveLength(1);
        expect(yield* fileSystem.readFileString(path.join(shadowHome, backups[0]!))).toBe(
          'model = "local"\n',
        );
      }),
    );

    it.effect("shares files Codex creates in the shadow home before the shared home has them", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");
        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
        );
        yield* materializeCodexShadowHome(layout);
        yield* writeTextFile(path.join(shadowHome, "installation_id"), "synthetic-id");
        yield* writeTextFile(path.join(shadowHome, "history.jsonl"), "first\n");
        yield* writeTextFile(path.join(shadowHome, "config.toml"), 'model = "local"\n');

        yield* materializeCodexShadowHome(layout);
        expect(yield* fileSystem.readFileString(path.join(sharedHome, "installation_id"))).toBe(
          "synthetic-id",
        );
        // Both homes now name one file, so neither side can start a second copy.
        yield* writeTextFile(path.join(shadowHome, "history.jsonl"), "first\nsecond\n");
        if (process.platform !== "win32") {
          expect(yield* fileSystem.readFileString(path.join(sharedHome, "history.jsonl"))).toBe(
            "first\nsecond\n",
          );
        }
        // Configuration in a user-chosen home is never copied into the shared one.
        expect(yield* fileSystem.exists(path.join(sharedHome, "config.toml"))).toBe(false);
        yield* materializeCodexShadowHome(layout);
        expect(
          (yield* fileSystem.readDirectory(shadowHome)).filter((name) => name.includes("backup")),
        ).toEqual([]);
      }),
    );

    it.effect("recovers when both homes already have their own copy of a Codex file", () =>
      Effect.gen(function* () {
        if (process.platform === "win32") return;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");
        yield* writeTextFile(path.join(sharedHome, "installation_id"), "terminal-id");
        yield* writeTextFile(path.join(shadowHome, "installation_id"), "cafe-id");
        yield* writeTextFile(path.join(sharedHome, "version.json"), "{}\n");
        yield* writeTextFile(path.join(shadowHome, "version.json"), "{}\n");
        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
        );

        // The backend and the provider daemon can prepare one home together.
        yield* Effect.all(
          [materializeCodexShadowHome(layout), materializeCodexShadowHome(layout)],
          {
            concurrency: "unbounded",
          },
        );
        for (const name of ["installation_id", "version.json"]) {
          expect(yield* fileSystem.readLink(path.join(shadowHome, name))).toBe(
            path.join(sharedHome, name),
          );
        }
        expect(yield* fileSystem.readFileString(path.join(sharedHome, "installation_id"))).toBe(
          "terminal-id",
        );
        const backups = (yield* fileSystem.readDirectory(shadowHome)).filter((name) =>
          name.includes(".cafe-backup-"),
        );
        // An identical copy is not worth keeping; a different one always is.
        expect(backups).toHaveLength(1);
        expect(backups[0]).toMatch(/^installation_id\.cafe-backup-/);
        expect(yield* fileSystem.readFileString(path.join(shadowHome, backups[0]!))).toBe(
          "cafe-id",
        );
      }),
    );

    it.effect("keeps the only copy when the shared entry points into the shadow home", () =>
      Effect.gen(function* () {
        if (process.platform === "win32") return;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");
        const history = path.join(shadowHome, "history.jsonl");
        yield* writeTextFile(history, "only copy\n");
        yield* fileSystem.symlink(history, path.join(sharedHome, "history.jsonl"));
        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
        );
        yield* materializeCodexShadowHome(layout, { cafeOwnedHome: true });
        for (const home of [sharedHome, shadowHome]) {
          expect(yield* fileSystem.readFileString(path.join(home, "history.jsonl"))).toBe(
            "only copy\n",
          );
        }
      }),
    );

    it.effect("still refuses a real directory where a shared directory belongs", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");
        yield* fileSystem.makeDirectory(path.join(shadowHome, "sessions"), { recursive: true });
        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
        );
        const error = yield* materializeCodexShadowHome(layout, { cafeOwnedHome: true }).pipe(
          Effect.flip,
        );
        expect(error.detail).toContain("already exists and is not a");
      }),
    );
  });

  describe("entry classification", () => {
    it("never links Codex runtime database files into shadow homes", () => {
      expect(isCodexShadowLocalEntryName("state_5.sqlite")).toBe(true);
      expect(isCodexShadowLocalEntryName("state_5.sqlite-wal")).toBe(true);
      expect(isCodexShadowLocalEntryName("future_state.sqlite3")).toBe(true);
      expect(isCodexShadowLocalEntryName("logs_2.sqlite-shm")).toBe(true);
      expect(isCodexShadowLocalEntryName("goals_1.sqlite-journal")).toBe(true);
      expect(shouldShareCodexShadowEntryName("state_5.sqlite")).toBe(false);
      expect(shouldShareCodexShadowEntryName("config.toml")).toBe(true);
      expect(shouldShareCodexShadowEntryName("sessions")).toBe(true);
      expect(shouldShareCodexShadowEntryName("auth.json")).toBe(false);
    });
  });
});
