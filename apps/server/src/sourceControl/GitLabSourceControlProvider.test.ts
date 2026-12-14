import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/unstable/process";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabSourceControlProvider from "./GitLabSourceControlProvider.ts";

function makeProvider(gitlab: Partial<GitLabCli.GitLabCliShape>) {
  return GitLabSourceControlProvider.make().pipe(
    Effect.provide(Layer.mock(GitLabCli.GitLabCli)(gitlab)),
  );
}

it.effect("looks up repository clone URLs via GitLab CLI", () =>
  Effect.gen(function* () {
    const expected = {
      nameWithOwner: "cafeai/cafe-code",
      url: "https://gitlab.com/cafeai/cafe-code",
      sshUrl: "git@gitlab.com:cafeai/cafe-code.git",
    };
    const provider = yield* makeProvider({
      getRepositoryCloneUrls: () => Effect.succeed(expected),
    });

    const result = yield* provider.getRepositoryCloneUrls({
      cwd: "/repo",
      repository: "cafeai/cafe-code",
    });

    assert.deepStrictEqual(result, expected);
  }),
);

it.effect("maps GitLab CLI errors into SourceControlProviderError", () =>
  Effect.gen(function* () {
    const provider = yield* makeProvider({
      getRepositoryCloneUrls: () =>
        Effect.fail(
          new GitLabCli.GitLabCliError({
            operation: "getRepositoryCloneUrls",
            detail: "Repository not found.",
          }),
        ),
    });

    const error = yield* provider
      .getRepositoryCloneUrls({
        cwd: "/repo",
        repository: "cafeai/missing",
      })
      .pipe(Effect.flip);

    assert.strictEqual(error.provider, "gitlab");
    assert.strictEqual(error.operation, "getRepositoryCloneUrls");
    assert.strictEqual(error.detail, "Repository not found.");
  }),
);

it("parses unauthenticated GitLab CLI status", () => {
  const auth = GitLabSourceControlProvider.discovery.parseAuth({
    stdout: "",
    stderr: "No token found for gitlab.com",
    exitCode: ChildProcessSpawner.ExitCode(1),
  });

  assert.strictEqual(auth.status, "unauthenticated");
});
