import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as BitbucketApi from "./BitbucketApi.ts";
import * as GitHubCli from "./GitHubCli.ts";
import * as GitLabCli from "./GitLabCli.ts";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";

function makeRegistry() {
  return SourceControlProviderRegistry.make().pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({}),
        Layer.mock(BitbucketApi.BitbucketApi)({}),
        Layer.mock(GitHubCli.GitHubCli)({}),
        Layer.mock(GitLabCli.GitLabCli)({}),
        Layer.mock(VcsProcess.VcsProcess)({}),
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-registry-test-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
  );
}

for (const kind of ["github", "gitlab", "azure-devops", "bitbucket"] as const) {
  it.effect(`routes directly to the ${kind} provider by kind`, () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry();
      const provider = yield* registry.get(kind);
      assert.strictEqual(provider.kind, kind);
    }),
  );
}

it.effect("returns an explicit error provider for unknown provider kinds", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry();
    const provider = yield* registry.get("unknown");
    const error = yield* provider
      .getRepositoryCloneUrls({
        cwd: "/repo",
        repository: "octocat/cafe-code",
      })
      .pipe(Effect.flip);

    assert.strictEqual(provider.kind, "unknown");
    assert.strictEqual(error.provider, "unknown");
    assert.strictEqual(error.operation, "getRepositoryCloneUrls");
  }),
);
