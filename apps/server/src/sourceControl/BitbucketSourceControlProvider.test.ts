import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as BitbucketApi from "./BitbucketApi.ts";
import * as BitbucketSourceControlProvider from "./BitbucketSourceControlProvider.ts";

function makeProvider(bitbucket: Partial<BitbucketApi.BitbucketApiShape>) {
  return BitbucketSourceControlProvider.make().pipe(
    Effect.provide(Layer.mock(BitbucketApi.BitbucketApi)(bitbucket)),
  );
}

it.effect("looks up repository clone URLs via Bitbucket API", () =>
  Effect.gen(function* () {
    const expected = {
      nameWithOwner: "cafeai/cafe-code",
      url: "https://bitbucket.org/cafeai/cafe-code.git",
      sshUrl: "git@bitbucket.org:cafeai/cafe-code.git",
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

it.effect("maps Bitbucket API errors into SourceControlProviderError", () =>
  Effect.gen(function* () {
    const provider = yield* makeProvider({
      getRepositoryCloneUrls: () =>
        Effect.fail(
          new BitbucketApi.BitbucketApiError({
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

    assert.strictEqual(error.provider, "bitbucket");
    assert.strictEqual(error.operation, "getRepositoryCloneUrls");
    assert.strictEqual(error.detail, "Repository not found.");
  }),
);

it.effect("builds discovery spec delegating auth probe to Bitbucket API", () =>
  Effect.gen(function* () {
    const discovery = yield* BitbucketSourceControlProvider.makeDiscovery().pipe(
      Effect.provide(
        Layer.mock(BitbucketApi.BitbucketApi)({
          probeAuth: Effect.succeed({
            status: "authenticated",
            account: Option.some("bitbucket-user"),
            host: Option.some("bitbucket.org"),
            detail: Option.none(),
          }),
        }),
      ),
    );

    assert.strictEqual(discovery.kind, "bitbucket");
    const auth = yield* discovery.probeAuth;
    assert.strictEqual(auth.status, "authenticated");
    assert.deepStrictEqual(auth.account, Option.some("bitbucket-user"));
  }),
);
