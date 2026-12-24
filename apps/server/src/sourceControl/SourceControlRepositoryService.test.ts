import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/unstable/process";

import {
  SourceControlRepositoryError,
  VcsProcessExitError,
  type SourceControlProviderError,
} from "@cafecode/contracts";

import { ServerConfig } from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import type * as SourceControlProvider from "./SourceControlProvider.ts";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "./SourceControlRepositoryService.ts";

const CLONE_URLS = {
  nameWithOwner: "octocat/t3code",
  url: "https://github.com/octocat/t3code",
  sshUrl: "git@github.com:octocat/t3code.git",
};

function makeProvider(
  overrides: Partial<SourceControlProvider.SourceControlProviderShape> = {},
): SourceControlProvider.SourceControlProviderShape {
  return {
    kind: "github",
    getRepositoryCloneUrls: () => Effect.succeed(CLONE_URLS),
    ...overrides,
  };
}

function processOutput(): VcsProcess.VcsProcessOutput {
  return {
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

function makeLayer(input: {
  readonly provider?: SourceControlProvider.SourceControlProviderShape;
  readonly vcsProcess?: Partial<VcsProcess.VcsProcessShape>;
}) {
  return SourceControlRepositoryService.layer.pipe(
    Layer.provide(
      Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
        get: () => Effect.succeed(input.provider ?? makeProvider()),
      }),
    ),
    Layer.provide(
      Layer.mock(VcsProcess.VcsProcess)({
        run: () => Effect.succeed(processOutput()),
        ...input.vcsProcess,
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-repos-" })),
    Layer.provideMerge(NodeServices.layer),
  );
}

it.effect("looks up repositories through the requested provider without search", () => {
  const calls: Array<{ cwd: string; repository: string }> = [];
  const provider = makeProvider({
    getRepositoryCloneUrls: (input) =>
      Effect.sync(() => {
        calls.push({ cwd: input.cwd, repository: input.repository });
        return CLONE_URLS;
      }),
  });

  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const result = yield* service.lookupRepository({
      provider: "github",
      repository: "octocat/t3code",
      cwd: "/workspace",
    });

    assert.deepStrictEqual(result, { provider: "github", ...CLONE_URLS });
    assert.deepStrictEqual(calls, [{ cwd: "/workspace", repository: "octocat/t3code" }]);
  }).pipe(Effect.provide(makeLayer({ provider })));
});

for (const { protocol, repositoryInput, remoteUrl } of [
  { protocol: undefined, repositoryInput: "octocat/t3code", remoteUrl: CLONE_URLS.url },
  { protocol: "auto", repositoryInput: "octocat/t3code", remoteUrl: CLONE_URLS.url },
  { protocol: "https", repositoryInput: CLONE_URLS.sshUrl, remoteUrl: CLONE_URLS.url },
  { protocol: "ssh", repositoryInput: "octocat/t3code", remoteUrl: CLONE_URLS.sshUrl },
  { protocol: undefined, repositoryInput: CLONE_URLS.sshUrl, remoteUrl: CLONE_URLS.sshUrl },
] as const) {
  it.effect(`clones ${repositoryInput} with ${protocol ?? "default"} protocol`, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-source-control-clone-parent-",
      });
      const destinationPath = path.join(parent, "t3code");
      const cloneCalls: Array<{ cwd: string; args: ReadonlyArray<string> }> = [];

      yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        const result = yield* service.cloneRepository({
          provider: "github",
          repository: repositoryInput,
          destinationPath,
          ...(protocol === undefined ? {} : { protocol }),
        });

        assert.deepStrictEqual(result, {
          cwd: destinationPath,
          remoteUrl,
          repository: { provider: "github", ...CLONE_URLS },
        });
        assert.deepStrictEqual(cloneCalls, [
          {
            cwd: parent,
            args: ["clone", "--", remoteUrl, "t3code"],
          },
        ]);
      }).pipe(
        Effect.provide(
          makeLayer({
            vcsProcess: {
              run: (input) =>
                Effect.sync(() => {
                  cloneCalls.push({ cwd: input.cwd, args: input.args });
                  return processOutput();
                }),
            },
          }),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
}

for (const { stderrDetail, exitCode, detail } of [
  {
    stderrDetail:
      "Cloning into 't3code'...\nHost key verification failed.\r\nfatal: Could not read from remote repository.",
    exitCode: 128,
    detail:
      "SSH host key verification failed. Use an HTTPS clone URL, or verify the server's SSH host key in your terminal before retrying.",
  },
  {
    stderrDetail: "fatal: Authentication failed",
    exitCode: 128,
    detail: "fatal: Authentication failed",
  },
] as const) {
  it.effect(`reports clone failure: ${detail}`, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-clone-failure-" });
      const calls: VcsProcess.VcsProcessInput[] = [];
      const vcsError = new VcsProcessExitError({
        operation: "SourceControlRepositoryService.cloneRepository",
        command: "git clone git@github.com:octocat/t3code.git t3code",
        cwd: parent,
        exitCode,
        detail: stderrDetail,
      });
      const provider = makeProvider({
        getRepositoryCloneUrls: () => Effect.die("unexpected lookup"),
      });

      yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        const error = yield* service
          .cloneRepository({
            provider: "github",
            remoteUrl: CLONE_URLS.sshUrl,
            destinationPath: path.join(parent, "t3code"),
          })
          .pipe(Effect.flip);

        assert.instanceOf(error, SourceControlRepositoryError);
        assert.strictEqual(error.detail, detail);
        assert.strictEqual(error.provider, "github");
        assert.strictEqual(error.cause, vcsError);
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0]?.command, "git");
        assert.strictEqual(calls[0]?.args.length, 4);
        assert.deepStrictEqual(calls[0]?.args, ["clone", "--", CLONE_URLS.sshUrl, "t3code"]);
        assert.strictEqual(calls[0]?.allowNonZeroExit, undefined);
        assert.strictEqual(calls[0]?.env, undefined);
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            vcsProcess: {
              run: (input) =>
                Effect.gen(function* () {
                  calls.push(input);
                  return yield* vcsError;
                }),
            },
          }),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
}

const realGitLayer = SourceControlRepositoryService.layer.pipe(
  Layer.provide(
    Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
      get: () => Effect.succeed(makeProvider()),
    }),
  ),
  Layer.provide(VcsProcess.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-real-git-" })),
  Layer.provideMerge(NodeServices.layer),
);

const runIsolatedGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const vcsProcess = yield* VcsProcess.VcsProcess;
    return yield* vcsProcess.run({
      operation: "test.git",
      command: "git",
      cwd,
      args,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
  }).pipe(Effect.provide(VcsProcess.layer));

it.effect("treats option-like destination names and remote URLs as positional git clone args", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempRoot = yield* fs.makeTempDirectoryScoped({
      prefix: "cafe-source-control-real-clone-",
    });
    const sourceRepo = path.join(tempRoot, "source-repo");
    const cloneParent = path.join(tempRoot, "clones");
    yield* fs.makeDirectory(sourceRepo, { recursive: true });
    yield* fs.makeDirectory(cloneParent, { recursive: true });

    yield* runIsolatedGit(sourceRepo, ["init"]);
    yield* fs.writeFileString(path.join(sourceRepo, "README.md"), "hello from source\n");
    // Keep the expected checkout bytes identical even on hosts using core.autocrlf.
    yield* fs.writeFileString(path.join(sourceRepo, ".gitattributes"), "README.md text eol=lf\n");
    yield* runIsolatedGit(sourceRepo, ["add", "README.md", ".gitattributes"]);
    yield* runIsolatedGit(sourceRepo, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "initial commit",
    ]);

    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;

    // Leading-dash destination that looks like --upload-pack must create a directory, never execute.
    const optionMarker = path.join(cloneParent, "option-marker");
    const optionDestination = path.join(cloneParent, "--upload-pack=touch option-marker");
    const optionClone = yield* service.cloneRepository({
      remoteUrl: sourceRepo,
      destinationPath: optionDestination,
    });
    assert.strictEqual(optionClone.cwd, optionDestination);
    assert.strictEqual(yield* fs.exists(optionMarker), false);
    assert.strictEqual(
      yield* fs.readFileString(path.join(optionDestination, "README.md")),
      "hello from source\n",
    );

    // Folder names with spaces and leading dashes still clone normally.
    const dashedSpacedDestination = path.join(cloneParent, "-my cloned repo");
    const dashedClone = yield* service.cloneRepository({
      remoteUrl: sourceRepo,
      destinationPath: dashedSpacedDestination,
    });
    assert.strictEqual(dashedClone.cwd, dashedSpacedDestination);
    assert.strictEqual(
      yield* fs.readFileString(path.join(dashedSpacedDestination, "README.md")),
      "hello from source\n",
    );

    // Leading-dash remoteUrl must not be interpreted as a git option either.
    const remoteMarker = path.join(cloneParent, "remote-marker");
    const remoteError = yield* service
      .cloneRepository({
        remoteUrl: "--upload-pack=touch remote-marker",
        destinationPath: path.join(cloneParent, "from-option-remote"),
      })
      .pipe(Effect.flip);
    assert.instanceOf(remoteError, SourceControlRepositoryError);
    assert.strictEqual(yield* fs.exists(remoteMarker), false);
  }).pipe(Effect.provide(realGitLayer)),
);
