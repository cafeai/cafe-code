import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/unstable/process";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsSourceControlProvider from "./AzureDevOpsSourceControlProvider.ts";

function makeProvider(azure: Partial<AzureDevOpsCli.AzureDevOpsCliShape>) {
  return AzureDevOpsSourceControlProvider.make().pipe(
    Effect.provide(Layer.mock(AzureDevOpsCli.AzureDevOpsCli)(azure)),
  );
}

it.effect("looks up repository clone URLs via Azure DevOps CLI", () =>
  Effect.gen(function* () {
    const expected = {
      nameWithOwner: "project/repo",
      url: "https://dev.azure.com/acme/project/_git/repo",
      sshUrl: "git@ssh.dev.azure.com:v3/acme/project/repo",
    };
    const provider = yield* makeProvider({
      getRepositoryCloneUrls: () => Effect.succeed(expected),
    });

    const result = yield* provider.getRepositoryCloneUrls({
      cwd: "/repo",
      repository: "project/repo",
    });

    assert.deepStrictEqual(result, expected);
  }),
);

it.effect("maps Azure DevOps CLI errors into SourceControlProviderError", () =>
  Effect.gen(function* () {
    const provider = yield* makeProvider({
      getRepositoryCloneUrls: () =>
        Effect.fail(
          new AzureDevOpsCli.AzureDevOpsCliError({
            operation: "getRepositoryCloneUrls",
            detail: "Repository not found.",
          }),
        ),
    });

    const error = yield* provider
      .getRepositoryCloneUrls({
        cwd: "/repo",
        repository: "project/missing",
      })
      .pipe(Effect.flip);

    assert.strictEqual(error.provider, "azure-devops");
    assert.strictEqual(error.operation, "getRepositoryCloneUrls");
    assert.strictEqual(error.detail, "Repository not found.");
  }),
);

it("parses authenticated Azure DevOps CLI status", () => {
  const auth = AzureDevOpsSourceControlProvider.discovery.parseAuth({
    stdout: "azure-user@example.com\n",
    stderr: "",
    exitCode: ChildProcessSpawner.ExitCode(0),
  });

  assert.strictEqual(auth.status, "authenticated");
});
