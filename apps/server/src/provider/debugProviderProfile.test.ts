// @effect-diagnostics nodeBuiltinImport:off
import { link, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import * as NodePath from "node:path";
import { tmpdir } from "node:os";

import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProviderDataProfile,
  ServerSettings,
} from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { collectUint8StreamText } from "../stream/collectUint8StreamText.ts";

import {
  applyDebugProviderSettingsDefaults,
  providerHome,
  describeProviderDataProfiles,
  prepareProviderHome,
  resolveProviderProfileAdmission,
} from "./debugProviderProfile.ts";

const profile = {
  dataProfile: "debug" as const,
  baseDir: NodePath.resolve("fixture-profile", ".debug"),
};
const instanceId = ProviderInstanceId.make("personal");
const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeProfile = Schema.decodeUnknownSync(ServerProviderDataProfile);

function admission(
  driver = "codex",
  config: unknown = {},
  environment: ReadonlyArray<{ name: string; value: string; sensitive: boolean }> = [],
) {
  return resolveProviderProfileAdmission({
    profile,
    instanceId,
    entry: { driver: ProviderDriverKind.make(driver), environment },
    config,
    enabled: true,
    baseEnvironment: {
      PATH: "fixture-bin",
      HOME: NodePath.resolve("production-home"),
      USERPROFILE: NodePath.resolve("production-home"),
      CODEX_HOME: NodePath.resolve("production-codex"),
      CODEX_SQLITE_HOME: NodePath.resolve("production-codex-sqlite"),
      CLAUDE_CONFIG_DIR: NodePath.resolve("production-claude"),
      CLAUDE_SECURESTORAGE_CONFIG_DIR: "production-keychain",
      GROK_HOME: NodePath.resolve("production-grok"),
      OPENAI_API_KEY: "inherited-secret",
      ANTHROPIC_AUTH_TOKEN: "inherited-secret",
      XAI_API_KEY: "inherited-secret",
    },
  });
}

describe("Debug provider profile admission", () => {
  it("describes owner-only manual setup targets without provider construction, credentials or native IO", () => {
    const profiles = describeProviderDataProfiles(profile, {
      [instanceId]: {
        driver: ProviderDriverKind.make("codex"),
        enabled: false,
        environment: [{ name: "OPENAI_API_KEY", value: "private-fixture-secret", sensitive: true }],
      },
      [ProviderInstanceId.make("shared")]: {
        driver: ProviderDriverKind.make("axiom"),
        enabled: true,
        debugStateSharing: true,
      },
      [ProviderInstanceId.make("unknown")]: {
        driver: ProviderDriverKind.make("future_driver"),
        enabled: true,
      },
      [ProviderInstanceId.make("invalid")]: {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: "invalid",
      },
    });
    expect(profiles?.[instanceId]).toEqual({
      scope: "unconfigured",
      nativeHome: providerHome(profile, "codex", instanceId),
      toolHome: "profile-local",
    });
    expect(profiles?.[ProviderInstanceId.make("shared")]).toEqual({ scope: "shared" });
    expect(profiles?.[ProviderInstanceId.make("unknown")]).toEqual({ scope: "unconfigured" });
    expect(profiles?.[ProviderInstanceId.make("invalid")]).toEqual({ scope: "unconfigured" });
    expect(JSON.stringify(profiles)).not.toContain("private-fixture-secret");
    expect(
      describeProviderDataProfiles({ ...profile, dataProfile: "production" }, {}),
    ).toBeUndefined();
  });
  it("disables every fresh built-in without changing Production defaults", () => {
    const settings = decodeSettings(applyDebugProviderSettingsDefaults({}));
    expect(Object.values(settings.providers).every((value) => !value.enabled)).toBe(true);
    expect(
      Object.values(settings.providerInstances).every((value) => value.enabled === false),
    ).toBe(true);
    expect(DEFAULT_SERVER_SETTINGS.providers.codex.enabled).toBe(true);
    expect(
      DEFAULT_SERVER_SETTINGS.providerInstances[ProviderInstanceId.make("axiom")]?.enabled,
    ).toBe(true);
  });

  it("preserves deliberate choices through sparse settings reloads", () => {
    const settings = decodeSettings(
      applyDebugProviderSettingsDefaults({
        providers: { codex: { enabled: true } },
        providerInstances: {
          personal: { driver: "codex", enabled: true },
          external: { driver: "future_driver", enabled: true, debugStateSharing: true },
          disabled: { driver: "grok", enabled: false, config: { enabled: true } },
        },
      }),
    );
    expect(settings.providers.codex.enabled).toBe(true);
    expect(settings.providers.claudeAgent.enabled).toBe(false);
    expect(settings.providerInstances[ProviderInstanceId.make("personal")]?.enabled).toBe(true);
    expect(settings.providerInstances[ProviderInstanceId.make("external")]?.debugStateSharing).toBe(
      true,
    );
    expect(settings.providerInstances[ProviderInstanceId.make("disabled")]?.enabled).toBe(false);
  });

  for (const driver of ["codex", "claudeAgent", "grok"]) {
    it(`pins ${driver} helpers and native launches to one private account`, () => {
      const result = admission(driver);
      expect(result.kind).toBe("admitted");
      if (result.kind !== "admitted") throw new Error("Expected private admission");
      const home = providerHome(profile, driver, instanceId);
      expect(result.nativeHome).toBe(home);
      expect(result.config).toMatchObject({ homePath: home });
      expect(result.processEnvironment).toMatchObject({
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: home,
        CODEX_SQLITE_HOME: home,
        CLAUDE_CONFIG_DIR: NodePath.join(home, ".claude"),
        GROK_HOME: home,
        PATH: "fixture-bin",
      });
      expect(result.processEnvironment.OPENAI_API_KEY).toBeUndefined();
      expect(result.processEnvironment.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(result.processEnvironment.XAI_API_KEY).toBeUndefined();
      expect(result.processEnvironment.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBeUndefined();
    });
  }

  it("does not silently replace explicit external homes, shadow history or Claude settings flags", () => {
    expect(admission("codex", { homePath: "~/.codex" }).kind).toBe("refused");
    expect(admission("codex", { shadowHomePath: "~/.codex-other" }).kind).toBe("refused");
    expect(admission("claudeAgent", { launchArgs: "--settings outside.json" }).kind).toBe(
      "refused",
    );
    expect(
      admission("claudeAgent", {}, [
        { name: "CLAUDE_CONFIG_DIR", value: "~/.claude-work", sensitive: false },
      ]).kind,
    ).toBe("refused");
    expect(
      resolveProviderProfileAdmission({
        profile: { ...profile, dataProfile: "production" },
        instanceId,
        entry: {
          driver: ProviderDriverKind.make("claudeAgent"),
          nativeHomeMode: "private",
          environment: [{ name: "CLAUDE_CONFIG_DIR", value: "~/.claude-work", sensitive: false }],
        },
        config: {},
        enabled: true,
        baseEnvironment: {},
      }).kind,
    ).toBe("refused");
    expect(
      admission("grok", {}, [{ name: "grok_home", value: "outside", sensitive: false }]).kind,
    ).toBe("refused");
    expect(admission("grok", { homePath: "~/external-grok" }).kind).toBe("refused");
    expect(
      admission("grok", {}, [{ name: "GROK_HOME", value: "~/external-grok", sensitive: false }])
        .kind,
    ).toBe("refused");
    expect(
      admission("codex", {}, [{ name: "CODEX_AUTH_JSON", value: "outside.json", sensitive: true }])
        .kind,
    ).toBe("refused");
  });

  it("allows deliberately configured credentials without inheriting the terminal account", () => {
    const result = admission("claudeAgent", {}, [
      { name: "ANTHROPIC_API_KEY", value: "explicit-fixture-key", sensitive: true },
    ]);
    expect(result.kind).toBe("admitted");
    if (result.kind !== "admitted") throw new Error("Expected private admission");
    expect(result.processEnvironment.ANTHROPIC_API_KEY).toBe("explicit-fixture-key");
    expect(result.processEnvironment.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
  });

  it("keeps removal tombstones through a real native Node child with extendEnv enabled", async () => {
    const fixtureKey = "CODEX_DEBUG_PROFILE_FIXTURE_TOKEN";
    const previous = process.env[fixtureKey];
    process.env[fixtureKey] = "synthetic-fixture-only";
    try {
      const result = resolveProviderProfileAdmission({
        profile,
        instanceId,
        entry: { driver: ProviderDriverKind.make("codex") },
        config: {},
        enabled: true,
        baseEnvironment: { [fixtureKey]: "synthetic-fixture-only" },
      });
      if (result.kind !== "admitted") throw new Error("Expected private admission");
      expect(Object.hasOwn(result.processEnvironment, fixtureKey)).toBe(true);
      expect(result.processEnvironment[fixtureKey]).toBeUndefined();
      const received = await Effect.runPromise(
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const child = yield* spawner.spawn(
            ChildProcess.make(
              process.execPath,
              ["-e", `process.stdout.write(String(process.env.${fixtureKey} === undefined))`],
              {
                env: result.processEnvironment,
                extendEnv: true,
                stdin: "ignore",
                stderr: "ignore",
              },
            ),
          );
          const stdout = yield* collectUint8StreamText({ stream: child.stdout, maxBytes: 16 });
          const exit = yield* child.exitCode;
          expect(Number(exit)).toBe(0);
          return stdout;
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      );
      expect(received.truncated).toBe(false);
      expect(received.text).toBe("true");
    } finally {
      if (previous === undefined) delete process.env[fixtureKey];
      else process.env[fixtureKey] = previous;
    }
  });

  it("requires explicit sharing for unsupported native homes and keeps disabling authoritative", () => {
    for (const driver of ["axiom", "opencode", "future_driver"]) {
      expect(admission(driver).kind).toBe("refused");
      const input = {
        profile,
        instanceId,
        entry: { driver: ProviderDriverKind.make(driver), debugStateSharing: true },
        config: {},
        enabled: true,
        baseEnvironment: { HOME: "deliberately-shared" },
      };
      expect(resolveProviderProfileAdmission(input)).toMatchObject({
        kind: "admitted",
        processEnvironment: { HOME: "deliberately-shared" },
      });
      expect(resolveProviderProfileAdmission({ ...input, enabled: false }).kind).toBe("refused");
    }
  });

  it("leaves Production native home and auth behavior unchanged", () => {
    const config = { homePath: "~/.codex", shadowHomePath: "~/.codex-account" };
    const environment = { HOME: "existing-home", OPENAI_API_KEY: "existing-key" };
    const result = resolveProviderProfileAdmission({
      profile: { ...profile, dataProfile: "production" },
      instanceId,
      entry: { driver: ProviderDriverKind.make("codex") },
      config,
      enabled: false,
      baseEnvironment: environment,
    });
    expect(result).toEqual({ kind: "admitted", config, processEnvironment: environment });
  });

  it("admits distinct new native homes and scrubs ambient credential selectors", () => {
    const production = { ...profile, dataProfile: "production" as const };
    const environment = {
      HOME: "ordinary-tools-home",
      AGY_ADC_AUTH: "true",
      GEMINI_API_KEY: "ambient-key",
      XAI_API_KEY: "ambient-key",
      CLAUDE_CONFIG_DIR: "ambient-config",
    };
    for (const driver of ["claudeAgent", "grok", "gemini"]) {
      const entry = { driver: ProviderDriverKind.make(driver), nativeHomeMode: "private" as const };
      const options = {
        profile: production,
        instanceId,
        entry,
        config: {},
        enabled: true,
        baseEnvironment: environment,
      };
      const result = resolveProviderProfileAdmission(options);
      if (result.kind !== "admitted") throw new Error(result.reason);
      const home = providerHome(production, driver, instanceId);
      expect(result.nativeHome).toBe(home);
      const sibling = resolveProviderProfileAdmission({
        ...options,
        instanceId: ProviderInstanceId.make("sibling"),
      });
      expect(sibling).toMatchObject({
        kind: "admitted",
        nativeHome: providerHome(production, driver, ProviderInstanceId.make("sibling")),
      });
      expect(result.processEnvironment.XAI_API_KEY).toBeUndefined();
      expect(
        describeProviderDataProfiles(production, { [instanceId]: entry })?.[instanceId],
      ).toEqual({
        scope: "profile-local",
        nativeHome: home,
        toolHome: driver === "gemini" ? "user" : "profile-local",
      });
      if (driver === "gemini") {
        expect(result.processEnvironment).toMatchObject({
          HOME: environment.HOME,
          AGY_ADC_AUTH: undefined,
          GEMINI_API_KEY: undefined,
        });
        expect(result.config).toEqual({});
        expect(
          resolveProviderProfileAdmission({
            ...options,
            entry: {
              ...entry,
              environment: [{ name: "agy_adc_auth", value: "true", sensitive: false }],
            },
          }).kind,
        ).toBe("refused");
      } else {
        expect(result.processEnvironment.HOME).toBe(home);
        expect(result.config).toMatchObject({ homePath: home });
      }
    }
  });

  it("keeps separate Debug Gemini sign-ins in the same tool home even with the old sharing flag", () => {
    const baseEnvironment = {
      HOME: NodePath.resolve("ordinary-home"),
      USERPROFILE: NodePath.resolve("user-profile"),
      XDG_CONFIG_HOME: NodePath.resolve("ordinary-config"),
      XDG_DATA_HOME: NodePath.resolve("ordinary-data"),
      XDG_CACHE_HOME: NodePath.resolve("ordinary-cache"),
      XDG_STATE_HOME: NodePath.resolve("ordinary-state"),
      APPDATA: NodePath.resolve("ordinary-appdata"),
      LOCALAPPDATA: NodePath.resolve("ordinary-localappdata"),
      GH_CONFIG_DIR: NodePath.resolve("ordinary-gh"),
    };
    const driver = ProviderDriverKind.make("gemini");
    const entry = {
      driver,
      enabled: true,
      nativeHomeMode: "private" as const,
      accountGeneration: "c16f2794-d868-4093-8583-a39d4db1c62c",
    };
    const privateHome = providerHome(profile, driver, instanceId, entry.accountGeneration);
    const options = {
      profile,
      instanceId,
      config: {},
      enabled: true,
      baseEnvironment: {
        ...baseEnvironment,
        AGY_ADC_AUTH: "true",
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
        GEMINI_API_KEY: "ambient-key",
        GOOGLE_APPLICATION_CREDENTIALS: "ambient-file",
        ANTIGRAVITY_HOME: "ambient-home",
      },
    };
    for (const account of [
      entry,
      { ...entry, debugStateSharing: true },
      { ...entry, debugStateSharing: false },
    ]) {
      const result = resolveProviderProfileAdmission({ ...options, entry: account });
      if (result.kind !== "admitted") throw new Error(result.reason);
      expect(result.nativeHome).toBe(privateHome);
      expect(result.processEnvironment).toMatchObject({
        ...baseEnvironment,
        AGY_ADC_AUTH: undefined,
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: undefined,
        GEMINI_API_KEY: undefined,
        GOOGLE_APPLICATION_CREDENTIALS: undefined,
        ANTIGRAVITY_HOME: undefined,
      });
      const proposed = describeProviderDataProfiles(profile, { [instanceId]: account })?.[
        instanceId
      ];
      expect(decodeProfile(proposed)).toEqual({
        scope: "profile-local",
        nativeHome: privateHome,
        toolHome: "user",
      });
    }
    const secondId = ProviderInstanceId.make("work");
    const second = resolveProviderProfileAdmission({ ...options, instanceId: secondId, entry });
    if (second.kind !== "admitted") throw new Error(second.reason);
    expect(second.nativeHome).toBe(
      providerHome(profile, driver, secondId, entry.accountGeneration),
    );
    expect(second.nativeHome).not.toBe(privateHome);
    expect(second.processEnvironment).toMatchObject(baseEnvironment);
    for (const name of ["HOME", "XDG_CONFIG_HOME", "agy_adc_auth", "GOOGLE_API_KEY"]) {
      expect(
        resolveProviderProfileAdmission({
          ...options,
          entry: {
            ...entry,
            debugStateSharing: true,
            environment: [{ name, value: "foreign", sensitive: false }],
          },
        }).kind,
      ).toBe("refused");
    }
  });

  it("requires explicit Debug consent to use a legacy or existing Antigravity login", () => {
    const options = {
      profile,
      instanceId,
      config: {},
      enabled: true,
      baseEnvironment: { HOME: "user" },
    };
    const driver = ProviderDriverKind.make("gemini");
    for (const account of [{ driver }, { driver, nativeHomeMode: "existing" as const }]) {
      expect(resolveProviderProfileAdmission({ ...options, entry: account }).kind).toBe("refused");
      const entry = { ...account, debugStateSharing: true };
      expect(resolveProviderProfileAdmission({ ...options, entry })).toEqual({
        kind: "admitted",
        processEnvironment: options.baseEnvironment,
        config: {},
      });
      expect(describeProviderDataProfiles(profile, { [instanceId]: entry })?.[instanceId]).toEqual({
        scope: "shared",
      });
      expect(resolveProviderProfileAdmission({ ...options, entry, enabled: false }).kind).toBe(
        "refused",
      );
    }
  });

  it("does not alias case-distinct account ids on Windows", () => {
    expect(providerHome(profile, "codex", ProviderInstanceId.make("Personal"))).not.toBe(
      providerHome(profile, "codex", ProviderInstanceId.make("personal")),
    );
  });

  it("creates only a private synthetic home and refuses directory aliases without modifying their target", async () => {
    const temporary = await mkdtemp(NodePath.join(tmpdir(), "cafe-debug-provider-profile-"));
    const outside = await mkdtemp(NodePath.join(tmpdir(), "cafe-debug-provider-outside-"));
    try {
      const localProfile = { dataProfile: "debug" as const, baseDir: temporary };
      const home = providerHome(localProfile, "codex", instanceId);
      await prepareProviderHome(localProfile, home);
      await writeFile(NodePath.join(outside, "sentinel"), "unchanged", { mode: 0o600 });
      await link(NodePath.join(outside, "sentinel"), NodePath.join(home, "auth.json"));
      await expect(prepareProviderHome(localProfile, home)).rejects.toThrow(
        "native account state contains an unsafe alias",
      );
      expect(await readFile(NodePath.join(outside, "sentinel"), "utf8")).toBe("unchanged");
      await rm(NodePath.join(home, "auth.json"));
      await rm(NodePath.join(temporary, "provider-homes"), { recursive: true });
      await symlink(
        outside,
        NodePath.join(temporary, "provider-homes"),
        process.platform === "win32" ? "junction" : "dir",
      );
      await expect(prepareProviderHome(localProfile, home)).rejects.toThrow(
        "unsafe directory alias",
      );
      expect(await readFile(NodePath.join(outside, "sentinel"), "utf8")).toBe("unchanged");
      await expect(
        prepareProviderHome(localProfile, NodePath.join(outside, "outside")),
      ).rejects.toThrow("escaped its data profile");
    } finally {
      await rm(temporary, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});
