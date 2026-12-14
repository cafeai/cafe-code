import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/unstable/process";

import * as GitHubCli from "./GitHubCli.ts";
import * as GitHubSourceControlProvider from "./GitHubSourceControlProvider.ts";

function makeProvider(github: Partial<GitHubCli.GitHubCliShape>) {
  return GitHubSourceControlProvider.make().pipe(
    Effect.provide(Layer.mock(GitHubCli.GitHubCli)(github)),
  );
}

it.effect("looks up repository clone URLs via GitHub CLI", () =>
  Effect.gen(function* () {
    let lookupInput: { readonly cwd: string; readonly repository: string } | null = null;
    const expected = {
      nameWithOwner: "cafeai/cafe-code",
      url: "https://github.com/cafeai/cafe-code",
      sshUrl: "git@github.com:cafeai/cafe-code.git",
    };
    const provider = yield* makeProvider({
      getRepositoryCloneUrls: (input) => {
        lookupInput = input;
        return Effect.succeed(expected);
      },
    });

    const result = yield* provider.getRepositoryCloneUrls({
      cwd: "/repo",
      repository: "cafeai/cafe-code",
    });

    assert.deepStrictEqual(lookupInput, {
      cwd: "/repo",
      repository: "cafeai/cafe-code",
    });
    assert.deepStrictEqual(result, expected);
  }),
);

it.effect("maps GitHub CLI errors into SourceControlProviderError", () =>
  Effect.gen(function* () {
    const provider = yield* makeProvider({
      getRepositoryCloneUrls: () =>
        Effect.fail(
          new GitHubCli.GitHubCliError({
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

    assert.strictEqual(error.provider, "github");
    assert.strictEqual(error.operation, "getRepositoryCloneUrls");
    assert.strictEqual(error.detail, "Repository not found.");
  }),
);

it("parses unauthenticated GitHub CLI status", () => {
  const auth = GitHubSourceControlProvider.discovery.parseAuth({
    stdout: "",
    stderr: "You are not logged into any GitHub hosts.",
    exitCode: ChildProcessSpawner.ExitCode(1),
  });

  assert.strictEqual(auth.status, "unauthenticated");
});
