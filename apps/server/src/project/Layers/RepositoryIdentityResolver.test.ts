import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";

import * as ProcessRunner from "../../processRunner.ts";
import { RepositoryIdentityResolver } from "../Services/RepositoryIdentityResolver.ts";
import {
  makeRepositoryIdentityResolver,
  type RepositoryIdentityResolverOptions,
  RepositoryIdentityResolverLive,
  repositoryIdentityFromRemoteOutput,
} from "./RepositoryIdentityResolver.ts";

const encodeIdentityJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const processRunner = yield* ProcessRunner.ProcessRunner;
    return yield* processRunner.run({
      command: "git",
      args: ["-C", cwd, ...args],
    });
  }).pipe(Effect.provide(ProcessRunner.layer));

const makeRepositoryIdentityResolverTestLayer = (options: RepositoryIdentityResolverOptions) =>
  Layer.effect(
    RepositoryIdentityResolver,
    makeRepositoryIdentityResolver({
      cacheCapacity: 16,
      ...options,
    }),
  ).pipe(Layer.provide(ProcessRunner.layer));

it.layer(NodeServices.layer)("RepositoryIdentityResolverLive", (it) => {
  it.effect("resolves a normalized identity and Git root from a nested workspace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempBase = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repository-identity-test-",
      });
      const repoRoot = path.join(tempBase, "my repo with spaces");
      const nestedWorkspace = path.join(repoRoot, "packages", "web");

      yield* fileSystem.makeDirectory(nestedWorkspace, { recursive: true });
      yield* git(repoRoot, ["init"]);
      yield* git(repoRoot, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

      const resolver = yield* RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(nestedWorkspace);

      expect(identity).not.toBeNull();
      expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
      const [identityInfo, repoInfo] = yield* Effect.all([
        fileSystem.stat(identity?.rootPath ?? ""),
        fileSystem.stat(repoRoot),
      ]);
      // Windows can spell the same directory through both its short 8.3 name
      // and its long name. Device/inode identity verifies the repository
      // contract without conflating spelling with filesystem identity.
      expect(identityInfo.dev).toBe(repoInfo.dev);
      expect(identityInfo.ino).toEqual(repoInfo.ino);
      expect(identity?.displayName).toBe("t3tools/t3code");
      expect(identity?.provider).toBe("github");
      expect(identity?.owner).toBe("t3tools");
      expect(identity?.name).toBe("t3code");
    }).pipe(Effect.provide(RepositoryIdentityResolverLive)),
  );

  it("maps remote output to repository identities without spawning Git", () => {
    const cases = [
      {
        name: "prefers upstream over origin",
        stdout: [
          "origin git@github.com:julius/t3code.git (fetch)",
          "origin git@github.com:julius/t3code.git (push)",
          "upstream git@github.com:T3Tools/t3code.git (fetch)",
        ].join("\n"),
        expected: {
          remoteName: "upstream",
          canonicalKey: "github.com/t3tools/t3code",
          displayName: "t3tools/t3code",
          owner: "t3tools",
          name: "t3code",
        },
      },
      {
        name: "uses the last path segment for nested GitLab groups",
        stdout: "origin git@gitlab.com:T3Tools/platform/t3code.git (fetch)",
        expected: {
          remoteName: "origin",
          canonicalKey: "gitlab.com/t3tools/platform/t3code",
          displayName: "t3tools/platform/t3code",
          owner: "t3tools",
          name: "t3code",
        },
      },
    ] as const;

    for (const testCase of cases) {
      const identity = repositoryIdentityFromRemoteOutput(testCase.stdout, "/repo");
      expect(identity, testCase.name).toMatchObject({
        canonicalKey: testCase.expected.canonicalKey,
        displayName: testCase.expected.displayName,
        owner: testCase.expected.owner,
        name: testCase.expected.name,
        rootPath: "/repo",
        locator: {
          source: "git-remote",
          remoteName: testCase.expected.remoteName,
        },
      });
    }

    expect(repositoryIdentityFromRemoteOutput("", "/repo")).toBeNull();
  });

  it.effect("caches missing identities until the negative TTL expires", () => {
    let remoteOutput = "";
    let loadCount = 0;
    const layer = makeRepositoryIdentityResolverTestLayer({
      negativeCacheTtl: Duration.millis(50),
      positiveCacheTtl: Duration.seconds(1),
      resolveCacheKey: () => Effect.succeed("/repo"),
      resolveFromCacheKey: (rootPath) =>
        Effect.sync(() => {
          loadCount += 1;
          return repositoryIdentityFromRemoteOutput(remoteOutput, rootPath);
        }),
    });

    return Effect.gen(function* () {
      const resolver = yield* RepositoryIdentityResolver;
      expect(yield* resolver.resolve("/workspace")).toBeNull();

      remoteOutput = "origin git@github.com:T3Tools/t3code.git (fetch)";
      expect(yield* resolver.resolve("/workspace")).toBeNull();
      expect(loadCount).toBe(1);

      yield* TestClock.adjust(Duration.millis(60));

      const refreshed = yield* resolver.resolve("/workspace");
      expect(refreshed?.canonicalKey).toBe("github.com/t3tools/t3code");
      expect(loadCount).toBe(2);
    }).pipe(Effect.provide(Layer.merge(TestClock.layer(), layer)));
  });

  it.effect("refreshes identities after the positive TTL", () => {
    let remoteOutput = "origin git@github.com:T3Tools/t3code.git (fetch)";
    let loadCount = 0;
    const layer = makeRepositoryIdentityResolverTestLayer({
      negativeCacheTtl: Duration.millis(50),
      positiveCacheTtl: Duration.millis(100),
      resolveCacheKey: () => Effect.succeed("/repo"),
      resolveFromCacheKey: (rootPath) =>
        Effect.sync(() => {
          loadCount += 1;
          return repositoryIdentityFromRemoteOutput(remoteOutput, rootPath);
        }),
    });

    return Effect.gen(function* () {
      const resolver = yield* RepositoryIdentityResolver;
      expect((yield* resolver.resolve("/workspace"))?.canonicalKey).toBe(
        "github.com/t3tools/t3code",
      );

      remoteOutput = "origin git@github.com:T3Tools/t3code-next.git (fetch)";
      expect((yield* resolver.resolve("/workspace"))?.canonicalKey).toBe(
        "github.com/t3tools/t3code",
      );
      expect(loadCount).toBe(1);

      yield* TestClock.adjust(Duration.millis(110));

      const refreshed = yield* resolver.resolve("/workspace");
      expect(refreshed?.canonicalKey).toBe("github.com/t3tools/t3code-next");
      expect(refreshed?.name).toBe("t3code-next");
      expect(loadCount).toBe(2);
    }).pipe(Effect.provide(Layer.merge(TestClock.layer(), layer)));
  });

  it("strips embedded credentials from returned remoteUrl and canonicalKey across HTTPS, SSH and SCP", () => {
    const cases = [
      {
        name: "HTTPS user and token",
        rawUrl: "https://oauth2:ghp_syntheticSecret123@github.com/T3Tools/t3code.git",
        expectedRemoteUrl: "https://github.com/T3Tools/t3code.git",
        expectedCanonicalKey: "github.com/t3tools/t3code",
        expectedProvider: "github",
        forbidden: ["oauth2", "ghp_syntheticSecret123"],
      },
      {
        name: "HTTPS token-only userinfo with query and fragment",
        rawUrl:
          "https://glpat_syntheticToken@gitlab.com/T3Tools/platform/t3code.git?private_token=syntheticQuery#frag",
        expectedRemoteUrl: "https://gitlab.com/T3Tools/platform/t3code.git",
        expectedCanonicalKey: "gitlab.com/t3tools/platform/t3code",
        expectedProvider: "gitlab",
        forbidden: ["glpat_syntheticToken", "syntheticQuery", "#frag"],
      },
      {
        name: "Azure DevOps HTTPS with embedded PAT",
        rawUrl: "https://syntheticUser:syntheticPat@dev.azure.com/acme/project/_git/repo",
        expectedRemoteUrl: "https://dev.azure.com/acme/project/_git/repo",
        expectedCanonicalKey: "dev.azure.com/acme/project/_git/repo",
        expectedProvider: "azure-devops",
        forbidden: ["syntheticUser", "syntheticPat"],
      },
      {
        name: "standard SSH URL with git user preserved",
        rawUrl: "ssh://git@github.com:2222/T3Tools/t3code.git",
        expectedRemoteUrl: "ssh://git@github.com:2222/T3Tools/t3code.git",
        expectedCanonicalKey: "github.com/t3tools/t3code",
        expectedProvider: "github",
        forbidden: [],
      },
      {
        name: "SSH URL with embedded password",
        rawUrl: "ssh://alice:syntheticSshPass@github.com:2222/T3Tools/t3code.git",
        expectedRemoteUrl: "ssh://github.com:2222/T3Tools/t3code.git",
        expectedCanonicalKey: "github.com/t3tools/t3code",
        expectedProvider: "github",
        forbidden: ["alice", "syntheticSshPass"],
      },
      {
        name: "standard SCP SSH remote preserved",
        rawUrl: "git@github.com:T3Tools/t3code.git",
        expectedRemoteUrl: "git@github.com:T3Tools/t3code.git",
        expectedCanonicalKey: "github.com/t3tools/t3code",
        expectedProvider: "github",
        forbidden: [],
      },
      {
        name: "credential-bearing SCP SSH remote",
        rawUrl: "alice:syntheticScpPass@github.com:T3Tools/t3code.git",
        expectedRemoteUrl: "github.com:T3Tools/t3code.git",
        expectedCanonicalKey: "github.com/t3tools/t3code",
        expectedProvider: "github",
        forbidden: ["alice", "syntheticScpPass"],
      },
      {
        name: "single-segment path HTTPS remote with credentials",
        rawUrl: "https://alice:syntheticSingleSecret@git.internal/repo.git",
        expectedRemoteUrl: "https://git.internal/repo.git",
        expectedCanonicalKey: "https://git.internal/repo",
        expectedProvider: "unknown",
        forbidden: ["alice", "syntheticSingleSecret"],
      },
      {
        name: "explicit helper remote",
        rawUrl: "https::https://user:syntheticPass@github.com/T3Tools/t3code.git",
        expectedRemoteUrl: "https://github.com/T3Tools/t3code.git",
        expectedCanonicalKey: "github.com/t3tools/t3code",
        expectedProvider: "github",
        forbidden: ["syntheticPass"],
      },
      {
        name: "SCP address without user",
        rawUrl: "github.com:T3Tools/t3code.git?token=syntheticToken",
        expectedRemoteUrl: "github.com:T3Tools/t3code.git",
        expectedCanonicalKey: "github.com/t3tools/t3code",
        expectedProvider: "github",
        forbidden: ["syntheticToken"],
      },
    ] as const;

    for (const testCase of cases) {
      const identity = repositoryIdentityFromRemoteOutput(
        `origin ${testCase.rawUrl} (fetch)`,
        "/repo",
      );
      expect(identity, testCase.name).not.toBeNull();
      expect(identity?.locator.remoteUrl, testCase.name).toBe(testCase.expectedRemoteUrl);
      expect(identity?.canonicalKey, testCase.name).toBe(testCase.expectedCanonicalKey);
      if (testCase.expectedProvider !== undefined) {
        expect(identity?.provider, testCase.name).toBe(testCase.expectedProvider);
      }
      const serialized = encodeIdentityJson(identity);
      for (const secret of testCase.forbidden) {
        expect(serialized, `${testCase.name} leaked ${secret}`).not.toContain(secret);
      }
    }
  });

  it.each([
    "https://alice:p@ss:syntheticBad@github.com:notaport/T3Tools/t3code.git",
    "https://syntheticOnlySecret@",
    "custom::opaque-argument",
  ])("omits unusable remotes instead of grouping them under a placeholder", (remote) => {
    expect(repositoryIdentityFromRemoteOutput(`origin ${remote} (fetch)`, "/repo")).toBeNull();
  });

  it.effect("caches only scrubbed repository identities without raw remote credentials", () => {
    let loadCount = 0;
    const layer = makeRepositoryIdentityResolverTestLayer({
      positiveCacheTtl: Duration.minutes(1),
      resolveCacheKey: () => Effect.succeed("/repo"),
      resolveFromCacheKey: (rootPath) =>
        Effect.sync(() => {
          loadCount += 1;
          return repositoryIdentityFromRemoteOutput(
            "origin https://oauth2:ghp_syntheticCachedSecret@github.com/T3Tools/t3code.git (fetch)",
            rootPath,
          );
        }),
    });

    return Effect.gen(function* () {
      const resolver = yield* RepositoryIdentityResolver;
      const first = yield* resolver.resolve("/workspace");
      const second = yield* resolver.resolve("/workspace");
      expect(loadCount).toBe(1);
      expect(first?.locator.remoteUrl).toBe("https://github.com/T3Tools/t3code.git");
      expect(second?.locator.remoteUrl).toBe("https://github.com/T3Tools/t3code.git");
      expect(encodeIdentityJson(second)).not.toContain("ghp_syntheticCachedSecret");
    }).pipe(Effect.provide(layer));
  });
});
