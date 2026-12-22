import { assert, it, afterEach, describe, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/unstable/process";
import { VcsProcessExitError } from "@cafecode/contracts";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitHubCli from "./GitHubCli.ts";

const processOutput = (stdout: string): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const mockRun = vi.fn<VcsProcess.VcsProcessShape["run"]>();

const layer = GitHubCli.layer.pipe(
  Layer.provide(
    Layer.mock(VcsProcess.VcsProcess)({
      run: mockRun,
    }),
  ),
);

afterEach(() => {
  mockRun.mockReset();
});

describe("GitHubCli.layer", () => {
  it.effect("reads repository clone URLs", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify({
              nameWithOwner: "octocat/codething-mvp",
              url: "https://github.com/octocat/codething-mvp",
              sshUrl: "git@github.com:octocat/codething-mvp.git",
            }),
          ),
        ),
      );

      const gh = yield* GitHubCli.GitHubCli;
      const result = yield* gh.getRepositoryCloneUrls({
        cwd: "/repo",
        repository: "octocat/codething-mvp",
      });

      assert.deepStrictEqual(result, {
        nameWithOwner: "octocat/codething-mvp",
        url: "https://github.com/octocat/codething-mvp",
        sshUrl: "git@github.com:octocat/codething-mvp.git",
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("surfaces an unauthenticated error when gh CLI is not logged in", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.fail(
          new VcsProcessExitError({
            operation: "GitHubCli.execute",
            command: "gh repo view octocat/codething-mvp",
            cwd: "/repo",
            exitCode: 1,
            detail: "not logged into any GitHub hosts. Run gh auth login to authenticate.",
          }),
        ),
      );

      const gh = yield* GitHubCli.GitHubCli;
      const error = yield* gh
        .getRepositoryCloneUrls({
          cwd: "/repo",
          repository: "octocat/codething-mvp",
        })
        .pipe(Effect.flip);

      assert.equal(error.message.includes("not authenticated"), true);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("separates option-like repository names with -- after flags", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify({
              nameWithOwner: "octocat/--web",
              url: "https://github.com/octocat/--web",
              sshUrl: "git@github.com:octocat/--web.git",
            }),
          ),
        ),
      );

      const gh = yield* GitHubCli.GitHubCli;
      yield* gh.getRepositoryCloneUrls({
        cwd: "/repo",
        repository: "--web",
      });

      assert.strictEqual(mockRun.mock.calls.length, 1);
      assert.deepStrictEqual(mockRun.mock.calls[0]?.[0].args, [
        "repo",
        "view",
        "--json",
        "nameWithOwner,url,sshUrl",
        "--",
        "--web",
      ]);
    }).pipe(Effect.provide(layer)),
  );
});
